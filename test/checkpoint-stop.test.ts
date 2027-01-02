// Integration tests for Daemon.checkpointStopSession (CAC-117):
//   - MCP session.stop routes through checkpointStopSession("manual")
//   - Dashboard POST /api/sessions/:id/stop routes through checkpointStopSession("dashboard")
//   - Capture failure / missing read-back leave the sprite alive with zero stopped events
//   - In-flight turns defer idle_sweep and return session_busy for manual/dashboard stops

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, SessionCheckpointStopError } from "../src/daemon.js";
import { startDashboard } from "../src/dashboard.js";
import { McpServer } from "../src/mcp.js";
import { hashPassword } from "../src/password.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { SESSION_CHECKPOINT_TTL_MS } from "../src/session-checkpoints.js";

const TENANT = "tenant-ckpt-stop";
const DASH_PASSWORD = "fake-dash-password-for-test";
const HEAD_SHA = "0123456789abcdef0123456789abcdef01234567";

interface MockSpritesState {
  sprites: Set<string>;
  checkpoints: Map<string, string[]>;
  ops: string[];
  checkpointMode: "ok" | "http_503";
  listMode: "ok" | "empty";
  execGate: Promise<void> | null;
  checkpointGate: Promise<void> | null;
}

function ndjson(events: Record<string, unknown>[]): string {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function sendNdjson(res: ServerResponse, events: Record<string, unknown>[]): void {
  res.writeHead(200, { "Content-Type": "application/x-ndjson" });
  res.end(ndjson(events));
}

function execEvents(stdout: string, exitCode = 0): Record<string, unknown>[] {
  return [
    { type: "exec_status", status: "started" },
    ...(stdout ? [{ type: "stdout", data: Buffer.from(stdout, "utf8").toString("base64"), encoding: "base64" }] : []),
    { type: "exec", exit_status: exitCode },
  ];
}

async function startMockSpritesServer(): Promise<{
  server: Server;
  baseUrl: string;
  state: MockSpritesState;
}> {
  const state: MockSpritesState = {
    sprites: new Set(),
    checkpoints: new Map(),
    ops: [],
    checkpointMode: "ok",
    listMode: "ok",
    execGate: null,
    checkpointGate: null,
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const bodyText = await readBody(req);
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      if (req.method === "POST" && path === "/v1/sprites") {
        const name =
          typeof body.name === "string" && body.name.length > 0
            ? body.name
            : `sprite-${state.sprites.size + 1}`;
        state.sprites.add(name);
        state.checkpoints.set(name, []);
        state.ops.push(`POST /v1/sprites:${name}`);
        sendJson(res, 201, { name, backend: "sprites_2" });
        return;
      }

      if (req.method === "GET" && path === "/v1/sprites") {
        sendJson(res, 200, {
          sprites: [...state.sprites].map((name) => ({ name, backend: "sprites_2" })),
          org: { backend: "sprites_2" },
        });
        return;
      }

      const spriteMatch = path.match(/^\/v1\/sprites\/([^/]+)$/);
      if (spriteMatch) {
        const name = decodeURIComponent(spriteMatch[1]);
        if (req.method === "GET") {
          if (!state.sprites.has(name)) {
            sendJson(res, 404, { error: "not_found" });
            return;
          }
          sendJson(res, 200, { name, backend: "sprites_2" });
          return;
        }
        if (req.method === "DELETE") {
          state.ops.push(`DELETE:${name}`);
          state.sprites.delete(name);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      const cpMatch = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoint$/);
      if (req.method === "POST" && cpMatch) {
        const name = decodeURIComponent(cpMatch[1]);
        state.ops.push(`CHECKPOINT:${name}`);
        if (state.checkpointGate) await state.checkpointGate;
        if (state.checkpointMode === "http_503") {
          sendJson(res, 503, { code: "storage_busy", error: "checkpoint storage unavailable" });
          return;
        }
        const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : `ckpt-${Date.now()}`;
        const list = state.checkpoints.get(name) ?? [];
        list.push(id);
        state.checkpoints.set(name, list);
        sendNdjson(res, [{ type: "info", data: `ID: ${id}` }]);
        return;
      }

      const listMatch = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoints$/);
      if (req.method === "GET" && listMatch) {
        const name = decodeURIComponent(listMatch[1]);
        state.ops.push(`LIST_CHECKPOINTS:${name}`);
        if (state.listMode === "empty") {
          sendJson(res, 200, { checkpoints: [] });
          return;
        }
        sendJson(res, 200, { checkpoints: [...(state.checkpoints.get(name) ?? [])] });
        return;
      }

      const execMatch = path.match(/^\/v1\/sprites\/([^/]+)\/exec$/);
      if (req.method === "POST" && execMatch) {
        const argv = Array.isArray(body.argv) ? body.argv.map(String) : [];
        const cmd = argv[argv.length - 1] ?? "";
        if (cmd.includes("HOLD_TURN") && state.execGate) {
          await state.execGate;
          sendNdjson(res, execEvents("done\n", 0));
          return;
        }
        if (cmd.includes("rev-parse --is-inside-work-tree")) {
          sendNdjson(res, execEvents("true\n", 0));
          return;
        }
        if (cmd.includes("rev-parse HEAD")) {
          sendNdjson(res, execEvents(`${HEAD_SHA}\n`, 0));
          return;
        }
        if (cmd.includes("rev-parse --abbrev-ref HEAD")) {
          sendNdjson(res, execEvents("feat/stop-test\n", 0));
          return;
        }
        if (cmd.includes("status --porcelain")) {
          sendNdjson(res, execEvents(" M src/index.ts\n", 0));
          return;
        }
        sendNdjson(res, execEvents("", 0));
        return;
      }

      sendJson(res, 404, { error: `unexpected ${req.method} ${path}` });
    })().catch((err) => {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, state };
}

interface TestRig {
  dataDir: string;
  daemon: Daemon;
  mcp: McpServer;
  dash: { url: string; close: () => Promise<void> };
  dashAuth: Record<string, string>;
  sprites: Awaited<ReturnType<typeof startMockSpritesServer>>;
  close: () => Promise<void>;
}

async function makeRig(): Promise<TestRig> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-ckpt-stop-"));
  const sprites = await startMockSpritesServer();
  const daemon = new Daemon({
    dataDir,
    tenantId: TENANT,
    localProviderEnabled: false,
    sprites: { token: "fake-sprites-token", baseUrl: sprites.baseUrl },
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  const runningDash = await startDashboard(daemon, {
    port: 0,
    host: "127.0.0.1",
    passwordHash: await hashPassword(DASH_PASSWORD),
  });
  const dash = { url: `http://127.0.0.1:${runningDash.port}`, close: () => runningDash.close() };
  const dashAuth = {
    Authorization: `Bearer ${DASH_PASSWORD}`,
    "Content-Type": "application/json",
  };
  return {
    dataDir,
    daemon,
    mcp,
    dash,
    dashAuth,
    sprites,
    async close() {
      await dash.close();
      await daemon.shutdown().catch(() => undefined);
      await new Promise<void>((resolve) => sprites.server.close(() => resolve()));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function parseMcpText(res: Record<string, unknown>): Record<string, unknown> {
  const content = res.content as { type: string; text: string }[];
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

void test("MCP session.stop routes through checkpointStopSession: capture -> verify -> destroy -> stop event -> metering", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "stop-proj",
      provider: "sprites",
      title: "Manual stop test",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;
    rig.sprites.state.ops.length = 0;

    const mcpRes = await rig.mcp.callTool("session.stop", { session_id: sid }, principal);
    assert.notEqual(mcpRes.isError, true);
    const body = parseMcpText(mcpRes);
    assert.equal(body.ok, true);
    assert.equal(body.stopped, sid);
    assert.equal(body.status, "stopped");
    assert.equal(typeof body.checkpoint_id, "string");
    const ckptId = body.checkpoint_id as string;
    assert.match(ckptId, /^cac-s-/);
    assert.equal(typeof body.expires_at, "string");

    // Exact order (Option A, CAC-118/CAC-119): capture -> read-back verify;
    // source sprite is parked (NOT deleted) so fork-restore stays valid.
    assert.deepEqual(rig.sprites.state.ops, [
      `CHECKPOINT:${spriteRef}`,
      `LIST_CHECKPOINTS:${spriteRef}`,
    ]);
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "checkpointed source sprite stays parked");
    assert.equal(rig.daemon.isSessionLive(sid, principal), false);

    // Persisted checkpoint metadata with 30-day expiry and git probe output.
    const stored = rig.daemon.store.sessionCheckpoints.get(TENANT, ckptId);
    assert.ok(stored);
    assert.equal(stored.session_id, sid);
    assert.equal(stored.title, "Manual stop test");
    assert.equal(stored.branch, "feat/stop-test");
    assert.equal(stored.head_commit, HEAD_SHA);
    assert.equal(stored.dirty_at_capture, true);
    assert.equal(Date.parse(stored.expires_at) - Date.parse(stored.taken_at), SESSION_CHECKPOINT_TTL_MS);

    // Terminal stopped event carries trigger and checkpoint ref.
    const stoppedEvents = rig.daemon.store
      .getEvents(TENANT, sid)
      .filter((e) => e.type === "session.state_changed" && e.payload.status === "stopped");
    assert.equal(stoppedEvents.length, 1);
    assert.equal(stoppedEvents[0].payload.trigger, "manual");
    assert.equal(stoppedEvents[0].payload.checkpoint_id, ckptId);
    assert.equal(stoppedEvents[0].payload.checkpoint_expires_at, stored.expires_at);
    // The stopped event carries the full checkpoint record (event-log contract).
    assert.equal(stoppedEvents[0].payload.source_ref, spriteRef);
    assert.equal(stoppedEvents[0].payload.branch, "feat/stop-test");
    assert.equal(stoppedEvents[0].payload.head_commit, HEAD_SHA);
    assert.equal(stoppedEvents[0].payload.repo, stored.repo);
    assert.equal(stoppedEvents[0].payload.title, "Manual stop test");
    assert.equal(stoppedEvents[0].payload.environment, stored.environment);
    assert.equal(stoppedEvents[0].payload.env_revision, stored.env_revision);
    assert.equal(stoppedEvents[0].payload.dirty_at_capture, true);
    assert.equal(stoppedEvents[0].payload.taken_at, stored.taken_at);
    assert.equal(stoppedEvents[0].payload.last_activity_at, stored.last_activity_at);

    // Metering settled.
    const metering = rig.daemon.store.listMeteringRecords(TENANT);
    assert.equal(metering.length, 1);
    assert.equal(metering[0].sessionId, sid);
    assert.equal(metering[0].source, "stop");
  } finally {
    await rig.close();
  }
});

void test("Dashboard POST /api/sessions/:id/stop routes live sessions through checkpointStopSession and reconciles non-live", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "dash-proj",
      provider: "sprites",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;

    const res = await fetch(`${rig.dash.url}/api/sessions/${sid}/stop`, {
      method: "POST",
      headers: rig.dashAuth,
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.was_live, true);
    assert.equal(body.status, "stopped");
    assert.equal(typeof body.checkpoint_id, "string");
    assert.equal(typeof body.expires_at, "string");
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "checkpointed source sprite stays parked");

    const stoppedEvents = rig.daemon.store
      .getEvents(TENANT, sid)
      .filter((e) => e.type === "session.state_changed" && e.payload.status === "stopped");
    assert.equal(stoppedEvents.length, 1);
    assert.equal(stoppedEvents[0].payload.trigger, "dashboard");
    assert.equal(stoppedEvents[0].payload.checkpoint_id, body.checkpoint_id);

    // Stopping an already-terminal session answers 409.
    const repeat = await fetch(`${rig.dash.url}/api/sessions/${sid}/stop`, {
      method: "POST",
      headers: rig.dashAuth,
    });
    assert.equal(repeat.status, 409);
    await repeat.text();

    // Non-live orphaned session still reconciles without a checkpoint.
    rig.daemon.store.registerSession({
      tenant_id: TENANT,
      session_id: "orphan-sess",
      environment: "default",
      project: "orphan",
      provider: "local",
      provider_ref: "/tmp/missing",
      workdir: "/tmp/missing",
      kind: "run",
    });
    rig.daemon.store.appendEvent({
      tenant_id: TENANT,
      session_id: "orphan-sess",
      seq: 1,
      type: "session.created",
      ts: new Date().toISOString(),
      payload: { environment: "default", project: "orphan", provider: "local" },
    });
    const recRes = await fetch(`${rig.dash.url}/api/sessions/orphan-sess/stop`, {
      method: "POST",
      headers: rig.dashAuth,
    });
    assert.equal(recRes.status, 200);
    const recBody = (await recRes.json()) as Record<string, unknown>;
    assert.equal(recBody.was_live, false);
    assert.equal(recBody.status, "stopped");
    assert.equal(recBody.checkpoint_id, null);
    assert.equal(recBody.expires_at, null);
  } finally {
    await rig.close();
  }
});

void test("Failure injection: capture failure and missing read-back leave sprite alive with zero stopped events", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "fail-proj",
      provider: "sprites",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;

    // Case 1: capture throws (HTTP 503).
    rig.sprites.state.checkpointMode = "http_503";
    rig.sprites.state.ops.length = 0;

    const mcpCap = await rig.mcp.callTool("session.stop", { session_id: sid }, principal);
    assert.equal(mcpCap.isError, true);
    const mcpCapBody = parseMcpText(mcpCap);
    assert.equal(mcpCapBody.ok, false);
    assert.equal(mcpCapBody.code, "checkpoint_capture_failed");
    assert.equal(mcpCapBody.session_id, sid);

    const dashCap = await fetch(`${rig.dash.url}/api/sessions/${sid}/stop`, {
      method: "POST",
      headers: rig.dashAuth,
    });
    assert.equal(dashCap.status, 502);
    const dashCapBody = (await dashCap.json()) as Record<string, unknown>;
    assert.equal(dashCapBody.code, "checkpoint_capture_failed");
    assert.equal(dashCapBody.session_id, sid);

    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "sprite stays alive after capture failure");
    assert.equal(rig.sprites.state.ops.some((op) => op.startsWith("DELETE:")), false);
    assert.equal(rig.daemon.isSessionLive(sid, principal), true);
    assert.equal(
      rig.daemon.store.getEvents(TENANT, sid).some((e) => e.type === "session.state_changed" && e.payload.status === "stopped"),
      false,
    );
    assert.deepEqual(rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, includeExpired: true }), []);
    assert.deepEqual(rig.daemon.store.listMeteringRecords(TENANT), []);

    // Case 2: capture succeeds but read-back list is missing the checkpoint id.
    rig.sprites.state.checkpointMode = "ok";
    rig.sprites.state.listMode = "empty";
    rig.sprites.state.ops.length = 0;

    const mcpVer = await rig.mcp.callTool("session.stop", { session_id: sid }, principal);
    assert.equal(mcpVer.isError, true);
    const mcpVerBody = parseMcpText(mcpVer);
    assert.equal(mcpVerBody.ok, false);
    assert.equal(mcpVerBody.code, "checkpoint_verification_failed");

    const dashVer = await fetch(`${rig.dash.url}/api/sessions/${sid}/stop`, {
      method: "POST",
      headers: rig.dashAuth,
    });
    assert.equal(dashVer.status, 502);
    const dashVerBody = (await dashVer.json()) as Record<string, unknown>;
    assert.equal(dashVerBody.code, "checkpoint_verification_failed");

    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "sprite stays alive after verification failure");
    assert.equal(rig.sprites.state.ops.some((op) => op.startsWith("DELETE:")), false);
    assert.equal(rig.daemon.isSessionLive(sid, principal), true);
    assert.equal(
      rig.daemon.store.getEvents(TENANT, sid).some((e) => e.type === "session.state_changed" && e.payload.status === "stopped"),
      false,
    );
    assert.deepEqual(rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, includeExpired: true }), []);
    assert.deepEqual(rig.daemon.store.listMeteringRecords(TENANT), []);
  } finally {
    await rig.close();
  }
});

void test("In-flight turn: idle_sweep defers, manual/dashboard report session_busy, then idle_sweep succeeds", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "busy-proj",
      provider: "sprites",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;

    let releaseTurn!: () => void;
    rig.sprites.state.execGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    rig.sprites.state.ops.length = 0;

    const agent = rig.daemon.agentFor(sid, principal);
    const execPromise = agent.exec("echo HOLD_TURN");
    try {
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(agent.hasInFlightTurn(), true);

      // idle_sweep defers cleanly without touching the sprite.
      const deferred = await rig.daemon.checkpointStopSession(sid, "idle_sweep", principal);
      assert.equal(deferred.stopped, false);
      assert.equal(deferred.deferred, true);
      assert.equal(deferred.was_live, true);
      assert.equal(deferred.checkpoint_id, null);
      assert.equal(deferred.expires_at, null);
      assert.equal(rig.sprites.state.ops.length, 0);

      // manual and dashboard stops fail closed with session_busy.
      await assert.rejects(
        () => rig.daemon.checkpointStopSession(sid, "manual", principal),
        (err: unknown) => err instanceof SessionCheckpointStopError && err.code === "session_busy",
      );
      const dashBusy = await fetch(`${rig.dash.url}/api/sessions/${sid}/stop`, {
        method: "POST",
        headers: rig.dashAuth,
      });
      assert.equal(dashBusy.status, 409);
      assert.equal(((await dashBusy.json()) as Record<string, unknown>).code, "session_busy");

      assert.equal(rig.sprites.state.sprites.has(spriteRef), true);
      assert.equal(rig.daemon.isSessionLive(sid, principal), true);
    } finally {
      // Release the gate even on assertion failure so cleanup cannot hang.
      releaseTurn();
      await execPromise.catch(() => undefined);
    }
    assert.equal(agent.hasInFlightTurn(), false);

    const swept = await rig.daemon.checkpointStopSession(sid, "idle_sweep", principal);
    assert.equal(swept.stopped, true);
    assert.equal(swept.deferred, undefined);
    assert.equal(swept.was_live, true);
    assert.equal(swept.status, "stopped");
    assert.ok(swept.checkpoint_id);
    const stored = rig.daemon.store.sessionCheckpoints.get(TENANT, swept.checkpoint_id);
    assert.ok(stored);
    assert.equal(Date.parse(stored.expires_at) - Date.parse(stored.taken_at), SESSION_CHECKPOINT_TTL_MS);
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "checkpointed source sprite stays parked");
  } finally {
    await rig.close();
  }
});

void test("Ledger stop fails open on capture 503: VM destroyed, stopped without checkpoint; manual still throws", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "ledger-proj",
      provider: "sprites",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;
    rig.sprites.state.checkpointMode = "http_503";
    rig.sprites.state.ops.length = 0;

    const res = await rig.daemon.checkpointStopSession(sid, "ledger", principal);
    assert.equal(res.stopped, true);
    assert.equal(res.checkpoint_id, null);
    assert.equal(res.expires_at, null);
    assert.ok(rig.sprites.state.ops.includes(`DELETE:${spriteRef}`), "VM destroyed on ledger fail-open");
    assert.equal(rig.sprites.state.sprites.has(spriteRef), false);
    assert.equal(rig.daemon.isSessionLive(sid, principal), false);
    assert.deepEqual(rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, includeExpired: true }), []);

    const stoppedEvents = rig.daemon.store
      .getEvents(TENANT, sid)
      .filter((e) => e.type === "session.state_changed" && e.payload.status === "stopped");
    assert.equal(stoppedEvents.length, 1);
    assert.equal(stoppedEvents[0].payload.trigger, "ledger");
    assert.equal("checkpoint_id" in stoppedEvents[0].payload, false);
    assert.equal(rig.daemon.store.listMeteringRecords(TENANT).length, 1);

    // Manual stops stay fail-closed on the same capture failure.
    const second = await rig.daemon.createSession({
      environment: "default",
      project: "ledger-proj-2",
      provider: "sprites",
      principal,
    });
    await assert.rejects(
      () => rig.daemon.checkpointStopSession(second.session_id, "manual", principal),
      (err: unknown) => err instanceof SessionCheckpointStopError && err.code === "checkpoint_capture_failed",
    );
    assert.equal(rig.daemon.isSessionLive(second.session_id, principal), true);
  } finally {
    await rig.close();
  }
});

void test("Stopping gate: new invocations refuse while a stop captures, then the stop completes", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "gate-proj",
      provider: "sprites",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;

    let releaseCapture!: () => void;
    rig.sprites.state.checkpointGate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    rig.sprites.state.ops.length = 0;

    const stopPromise = rig.daemon.checkpointStopSession(sid, "manual", principal);
    try {
      for (let i = 0; i < 200 && !rig.sprites.state.ops.includes(`CHECKPOINT:${spriteRef}`); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(rig.sprites.state.ops.includes(`CHECKPOINT:${spriteRef}`), "capture in flight");
      assert.throws(() => rig.daemon.agentFor(sid, principal), /stopping/);
      await assert.rejects(() => rig.daemon.withLiveAgent(sid, principal), /stopping/);
    } finally {
      releaseCapture();
    }
    const res = await stopPromise;
    assert.equal(res.stopped, true);
    assert.equal(typeof res.checkpoint_id, "string");
    assert.equal(rig.daemon.isSessionLive(sid, principal), false);
  } finally {
    await rig.close();
  }
});

void test("Publish failure after capture: retry reuses the same checkpoint and provider creates once", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({
      environment: "default",
      project: "retry-proj",
      provider: "sprites",
      principal,
    });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;

    const broker = rig.daemon.broker as unknown as {
      publish: (ev: { type: string; payload: { status?: unknown } }) => Promise<void>;
    };
    const originalPublish = broker.publish.bind(rig.daemon.broker);
    let failStoppedPublish = true;
    broker.publish = async (ev) => {
      if (failStoppedPublish && ev.type === "session.state_changed" && ev.payload.status === "stopped") {
        failStoppedPublish = false;
        throw new Error("injected publish failure");
      }
      return originalPublish(ev);
    };

    rig.sprites.state.ops.length = 0;
    await assert.rejects(
      () => rig.daemon.checkpointStopSession(sid, "manual", principal),
      /injected publish failure/,
    );
    assert.equal(rig.daemon.isSessionLive(sid, principal), true, "live entry intact after publish failure");
    assert.equal(rig.sprites.state.ops.filter((op) => op.startsWith("CHECKPOINT:")).length, 1);
    const rows = rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, includeExpired: true });
    assert.equal(rows.length, 1);
    assert.equal(
      rig.daemon.store.getEvents(TENANT, sid).some((e) => e.type === "session.state_changed" && e.payload.status === "stopped"),
      false,
    );

    const res = await rig.daemon.checkpointStopSession(sid, "manual", principal);
    broker.publish = originalPublish;
    assert.equal(res.checkpoint_id, rows[0].checkpoint_id);
    assert.equal(
      rig.sprites.state.ops.filter((op) => op.startsWith("CHECKPOINT:")).length,
      1,
      "provider checkpoint created exactly once across the retry",
    );
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "checkpointed source sprite stays parked");
    const stoppedEvents = rig.daemon.store
      .getEvents(TENANT, sid)
      .filter((e) => e.type === "session.state_changed" && e.payload.status === "stopped");
    assert.equal(stoppedEvents.length, 1);
    assert.equal(stoppedEvents[0].payload.checkpoint_id, rows[0].checkpoint_id);
  } finally {
    await rig.close();
  }
});
