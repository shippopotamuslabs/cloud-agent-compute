// Unit/integration tests for CAC-119:
//   - 7-day idle checkpoint-stop sweep on SpriteReconciler (6d untouched, 7d swept)
//   - waiting-state and dirty-git 7d sessions are still swept
//   - in-flight turn defers, then sweeps once finished
//   - capture failure leaves sprite alive and retries next tick
//   - Option A: parked source sprite protected from ENC-809 while checkpoint is active
//   - 30-day expiry pass: deletes parked source sprite when unused, OR wakes + deletes
//     only the expired checkpoint on 409 sprite_not_running when source is shared
//   - ENC-999 separation: live 24h session untouched; handle-less 24h session reaped

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, SESSION_IDLE_SWEEP_MS } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { SESSION_CHECKPOINT_TTL_MS } from "../src/session-checkpoints.js";

const TENANT = "tenant-cac119";
const DAY_MS = 86_400_000;
const BASE_NOW = Date.parse("2027-01-02T12:00:00.000Z");

interface MockState {
  sprites: Set<string>;
  checkpoints: Map<string, Set<string>>;
  awake: Set<string>;
  ops: string[];
  checkpointMode: "ok" | "http_503";
  dirtyGit: boolean;
  coldDeleteReturns409: boolean;
  execGate: Promise<void> | null;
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
  res.end(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

function execEvents(stdout: string, exitStatus = 0): Record<string, unknown>[] {
  return [
    { type: "exec_status", status: "started" },
    ...(stdout
      ? [{ type: "stdout", data: Buffer.from(stdout, "utf8").toString("base64"), encoding: "base64" }]
      : []),
    { type: "exec", exit_status: exitStatus },
  ];
}

async function startMockSprites(): Promise<{ server: Server; baseUrl: string; state: MockState }> {
  const state: MockState = {
    sprites: new Set(),
    checkpoints: new Map(),
    awake: new Set(),
    ops: [],
    checkpointMode: "ok",
    dirtyGit: false,
    coldDeleteReturns409: false,
    execGate: null,
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      const bodyText = await readBody(req);
      const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};

      if (req.method === "GET" && path === "/v1/sprites") {
        sendJson(res, 200, {
          sprites: [...state.sprites].map((name) => ({ name, backend: "sprites_2" })),
          org: { name: "mock-org", running: 0, warm: 0, cold: state.sprites.size, running_limit: 100, warm_limit: 100 },
        });
        return;
      }
      if (req.method === "POST" && path === "/v1/sprites") {
        const name = typeof body.name === "string" && body.name ? body.name : `sprite-${state.sprites.size + 1}`;
        state.sprites.add(name);
        state.checkpoints.set(name, new Set());
        state.awake.add(name);
        sendJson(res, 201, { name, backend: "sprites_2" });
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
          state.ops.push(`DELETE_SPRITE:${name}`);
          state.sprites.delete(name);
          state.checkpoints.delete(name);
          state.awake.delete(name);
          res.writeHead(204);
          res.end();
          return;
        }
      }
      const cpCreate = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoint$/);
      if (req.method === "POST" && cpCreate) {
        const name = decodeURIComponent(cpCreate[1]);
        state.ops.push(`CHECKPOINT:${name}`);
        if (state.checkpointMode === "http_503") {
          sendJson(res, 503, { code: "storage_busy", error: "busy" });
          return;
        }
        const id = typeof body.id === "string" && body.id ? body.id : `ckpt-${Date.now()}`;
        const set = state.checkpoints.get(name) ?? new Set();
        set.add(id);
        state.checkpoints.set(name, set);
        sendNdjson(res, [{ type: "info", data: `ID: ${id}` }]);
        return;
      }
      const cpList = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoints$/);
      if (req.method === "GET" && cpList) {
        const name = decodeURIComponent(cpList[1]);
        const set = state.checkpoints.get(name) ?? new Set();
        sendJson(
          res,
          200,
          [...set].map((id) => ({ id, comment: "mock", create_time: "2027-01-02T00:00:00.000Z", is_auto: false })),
        );
        return;
      }
      const cpDel = path.match(/^\/v1\/sprites\/([^/]+)\/checkpoints\/([^/]+)$/);
      if (req.method === "DELETE" && cpDel) {
        const name = decodeURIComponent(cpDel[1]);
        const id = decodeURIComponent(cpDel[2]);
        if (state.coldDeleteReturns409 && !state.awake.has(name)) {
          state.ops.push(`DELETE_CKPT_COLD_409:${name}:${id}`);
          sendJson(res, 409, { error: { code: "sprite_not_running", message: "Sprite not running." } });
          return;
        }
        state.ops.push(`DELETE_CKPT:${name}:${id}`);
        state.checkpoints.get(name)?.delete(id);
        res.writeHead(204);
        res.end();
        return;
      }
      const execMatch = path.match(/^\/v1\/sprites\/([^/]+)\/exec$/);
      if (req.method === "POST" && execMatch) {
        const name = decodeURIComponent(execMatch[1]);
        state.awake.add(name);
        const argv = Array.isArray(body.argv) ? body.argv.map(String) : [];
        const cmd = argv[argv.length - 1] ?? "";
        if (cmd.includes("HOLD_TURN") && state.execGate) {
          await state.execGate;
          sendNdjson(res, execEvents("ok\n", 0));
          return;
        }
        if (cmd.endsWith("&& true") || cmd === "true") {
          state.ops.push(`WAKE:${name}`);
          sendNdjson(res, execEvents("", 0));
          return;
        }
        if (cmd.includes("rev-parse --is-inside-work-tree")) {
          sendNdjson(res, execEvents("true\n", 0));
          return;
        }
        if (cmd.includes("rev-parse HEAD")) {
          sendNdjson(res, execEvents("0123456789abcdef0123456789abcdef01234567\n", 0));
          return;
        }
        if (cmd.includes("rev-parse --abbrev-ref HEAD")) {
          sendNdjson(res, execEvents("main\n", 0));
          return;
        }
        if (cmd.includes("status --porcelain")) {
          sendNdjson(res, execEvents(state.dirtyGit ? " M dirty.ts\n" : "", 0));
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

async function makeRig() {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-119-"));
  const sprites = await startMockSprites();
  let nowMs = BASE_NOW;
  const daemon = new Daemon({
    dataDir,
    tenantId: TENANT,
    localProviderEnabled: false,
    sprites: { token: "fake-sprites-token", baseUrl: sprites.baseUrl },
    spriteReaper: {
      intervalMs: 0,
      graceMs: 0,
      enabled: true,
      now: () => nowMs,
      idleStopMs: SESSION_IDLE_SWEEP_MS,
    },
  });
  daemon.start();
  return {
    daemon,
    sprites,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    getNow: () => nowMs,
    async close() {
      await daemon.shutdown().catch(() => undefined);
      await new Promise<void>((resolve) => sprites.server.close(() => resolve()));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

void test("7-day idle sweep: 6d untouched, 7d swept+parked, protected from ENC-809, expired at +30d", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({ environment: "default", provider: "sprites", principal });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;
    const state = rig.daemon.getState(sid, principal)!;
    const lastMs = Date.parse(state.last_activity_at ?? state.created_at!);

    // 6 days idle: untouched.
    rig.setNow(lastMs + 6 * DAY_MS);
    const at6d = await rig.daemon.reconcileSpritesOnce();
    assert.equal(at6d.idleStopped, 0);
    assert.equal(rig.daemon.isSessionLive(sid, principal), true);

    // 7 days idle: checkpointed, stopped, and parked (NOT deleted).
    rig.setNow(lastMs + 7 * DAY_MS);
    const at7d = await rig.daemon.reconcileSpritesOnce();
    assert.equal(at7d.idleStopped, 1);
    assert.equal(at7d.reaped, 0);
    assert.equal(rig.daemon.isSessionLive(sid, principal), false);
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true, "source sprite parked");

    const ckpts = rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, now: rig.getNow() });
    assert.equal(ckpts.length, 1);
    assert.equal(Date.parse(ckpts[0].expires_at), lastMs + 7 * DAY_MS + SESSION_CHECKPOINT_TTL_MS);

    // ENC-809 must NOT reap the parked sprite while its checkpoint is unexpired.
    rig.setNow(lastMs + 20 * DAY_MS);
    const at20d = await rig.daemon.reconcileSpritesOnce();
    assert.equal(at20d.reaped, 0);
    assert.equal(at20d.checkpointsExpired, 0);
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true);

    // At taken_at + 30d: expiry pass deletes the parked source sprite and DB row.
    rig.setNow(Date.parse(ckpts[0].expires_at));
    const atExpiry = await rig.daemon.reconcileSpritesOnce();
    assert.equal(atExpiry.checkpointsExpired, 1);
    assert.equal(rig.sprites.state.sprites.has(spriteRef), false);
    assert.deepEqual(rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, includeExpired: true }), []);
  } finally {
    await rig.close();
  }
});

void test("7-day idle sweep: waiting-state and dirty-git sessions are still swept", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    rig.sprites.state.dirtyGit = true;
    const created = await rig.daemon.createSession({ environment: "default", provider: "sprites", principal });
    const sid = created.session_id;
    const agent = rig.daemon.agentFor(sid, principal);
    agent.setWaiting("waiting on owner");
    await agent.flushEvents();
    await rig.daemon.flushEvents();
    assert.equal(rig.daemon.getState(sid, principal)?.status, "waiting");

    const lastMs = Date.parse(rig.daemon.getState(sid, principal)!.last_activity_at!);
    rig.setNow(lastMs + 7 * DAY_MS + 60_000);
    const res = await rig.daemon.reconcileSpritesOnce();
    assert.equal(res.idleStopped, 1);
    assert.equal(rig.daemon.isSessionLive(sid, principal), false);

    const ckpts = rig.daemon.store.sessionCheckpoints.list({ tenantId: TENANT, now: rig.getNow() });
    assert.equal(ckpts.length, 1);
    assert.equal(ckpts[0].dirty_at_capture, true);
  } finally {
    await rig.close();
  }
});

void test("7-day idle sweep: in-flight turn defers and capture failure leaves sprite alive", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const created = await rig.daemon.createSession({ environment: "default", provider: "sprites", principal });
    const sid = created.session_id;
    const spriteRef = rig.daemon.store.getSessionRecord(TENANT, sid)!.provider_ref!;
    const lastMs = Date.parse(rig.daemon.getState(sid, principal)!.last_activity_at!);
    rig.setNow(lastMs + 7 * DAY_MS + 60_000);

    let release: (() => void) | undefined;
    rig.sprites.state.execGate = new Promise<void>((r) => {
      release = r;
    });
    const execPromise = rig.daemon.agentFor(sid, principal).exec("echo HOLD_TURN");
    try {
      await new Promise((r) => setTimeout(r, 50));

      const deferred = await rig.daemon.reconcileSpritesOnce();
      assert.equal(deferred.idleDeferred, 1);
      assert.equal(deferred.idleStopped, 0);
      assert.equal(rig.daemon.isSessionLive(sid, principal), true);
    } finally {
      release?.();
      await execPromise.catch(() => undefined);
    }

    // Capture failure leaves sprite alive and retries next tick.
    rig.sprites.state.checkpointMode = "http_503";
    const failed = await rig.daemon.reconcileSpritesOnce();
    assert.equal(failed.idleStopped, 0);
    assert.equal(rig.daemon.isSessionLive(sid, principal), true);
    assert.equal(rig.sprites.state.sprites.has(spriteRef), true);

    rig.sprites.state.checkpointMode = "ok";
    const retried = await rig.daemon.reconcileSpritesOnce();
    assert.equal(retried.idleStopped, 1);
    assert.equal(rig.daemon.isSessionLive(sid, principal), false);
  } finally {
    await rig.close();
  }
});

void test("30-day expiry pass on shared cold source wakes sprite and deletes only expired checkpoint", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  try {
    const sharedSource = "cac-shared-source-sprite";
    rig.sprites.state.sprites.add(sharedSource);
    rig.sprites.state.checkpoints.set(sharedSource, new Set(["ckpt-old", "ckpt-fresh"]));
    rig.sprites.state.awake.delete(sharedSource);
    rig.sprites.state.coldDeleteReturns409 = true;

    rig.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "ckpt-old",
      tenant_id: TENANT,
      session_id: "sess-old",
      source_ref: sharedSource,
      title: null,
      environment: "default",
      env_revision: null,
      repo: null,
      branch: null,
      head_commit: null,
      dirty_at_capture: false,
      taken_at: BASE_NOW - 31 * DAY_MS,
      last_activity_at: null,
    });
    rig.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "ckpt-fresh",
      tenant_id: TENANT,
      session_id: "sess-fresh",
      source_ref: sharedSource,
      title: null,
      environment: "default",
      env_revision: null,
      repo: null,
      branch: null,
      head_commit: null,
      dirty_at_capture: false,
      taken_at: BASE_NOW - 2 * DAY_MS,
      last_activity_at: null,
    });

    const res = await rig.daemon.reconcileSpritesOnce();
    assert.equal(res.checkpointsExpired, 1);
    assert.equal(rig.sprites.state.sprites.has(sharedSource), true, "shared source sprite stays alive");
    assert.equal(rig.daemon.store.sessionCheckpoints.get(TENANT, "ckpt-old"), null);
    assert.ok(rig.daemon.store.sessionCheckpoints.get(TENANT, "ckpt-fresh"));
    assert.ok(rig.sprites.state.ops.includes(`DELETE_CKPT_COLD_409:${sharedSource}:ckpt-old`));
    assert.ok(rig.sprites.state.ops.includes(`WAKE:${sharedSource}`));
    assert.ok(rig.sprites.state.ops.includes(`DELETE_CKPT:${sharedSource}:ckpt-old`));
  } finally {
    await rig.close();
  }
});

void test("ENC-999 separation: live 24h session untouched, handle-less 24h orphan reaped", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  const principal = ownerBreakglassPrincipal(TENANT);
  try {
    const liveCreated = await rig.daemon.createSession({ environment: "default", provider: "sprites", principal });
    const liveSid = liveCreated.session_id;
    const oldTs = new Date(BASE_NOW - 25 * 60 * 60 * 1000).toISOString();

    // Handle-less orphaned session older than 24h.
    rig.daemon.store.registerSession({
      tenant_id: TENANT,
      session_id: "zombie-24h",
      environment: "default",
      project: "z",
      provider: "sprites",
      provider_ref: "cac-zombie-ref",
      workdir: null,
      kind: "run",
    });
    rig.daemon.store.appendEvent({
      tenant_id: TENANT,
      session_id: "zombie-24h",
      seq: 1,
      type: "session.created",
      ts: oldTs,
      payload: { environment: "default", project: "z", provider: "sprites" },
    });

    rig.setNow(BASE_NOW + 25 * 60 * 60 * 1000);
    const res = await rig.daemon.reconcileSpritesOnce();
    assert.equal(res.zombieReaped, 1);
    assert.equal(res.idleStopped, 0);
    assert.equal(rig.daemon.isSessionLive(liveSid, principal), true, "live 24h session never enters ENC-999");
    assert.equal(rig.daemon.getState("zombie-24h", principal)?.status, "stopped");
  } finally {
    await rig.close();
  }
});

void test("30-day expiry keeps the row when the source is in use and deleteCheckpoint is unavailable", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  try {
    const sharedSource = "cac-shared-no-delete-sprite";
    rig.sprites.state.sprites.add(sharedSource);
    rig.sprites.state.checkpoints.set(sharedSource, new Set(["ckpt-old", "ckpt-fresh"]));

    rig.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "ckpt-old",
      tenant_id: TENANT,
      session_id: "sess-old",
      source_ref: sharedSource,
      title: null,
      environment: "default",
      env_revision: null,
      repo: null,
      branch: null,
      head_commit: null,
      dirty_at_capture: false,
      taken_at: BASE_NOW - 31 * DAY_MS,
      last_activity_at: null,
    });
    rig.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "ckpt-fresh",
      tenant_id: TENANT,
      session_id: "sess-fresh",
      source_ref: sharedSource,
      title: null,
      environment: "default",
      env_revision: null,
      repo: null,
      branch: null,
      head_commit: null,
      dirty_at_capture: false,
      taken_at: BASE_NOW - 2 * DAY_MS,
      last_activity_at: null,
    });

    const provider = (
      rig.daemon as unknown as { providers: Map<string, { deleteCheckpoint?: unknown }> }
    ).providers.get("sprites");
    assert.ok(provider);
    const originalDelete = provider.deleteCheckpoint;
    provider.deleteCheckpoint = undefined;
    try {
      const res = await rig.daemon.reconcileSpritesOnce();
      assert.equal(res.checkpointsExpired, 0);
      assert.ok(rig.daemon.store.sessionCheckpoints.get(TENANT, "ckpt-old"), "expired row kept for retry");
      assert.equal(rig.sprites.state.sprites.has(sharedSource), true);
    } finally {
      provider.deleteCheckpoint = originalDelete;
    }
  } finally {
    await rig.close();
  }
});

void test("30-day expiry keeps the row when the source is unused and destroyByRef is unavailable", { timeout: 60_000 }, async () => {
  const rig = await makeRig();
  try {
    const lonelySource = "cac-lonely-no-destroy-sprite";
    rig.sprites.state.sprites.add(lonelySource);
    rig.sprites.state.checkpoints.set(lonelySource, new Set(["ckpt-lonely"]));

    rig.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "ckpt-lonely",
      tenant_id: TENANT,
      session_id: "sess-lonely",
      source_ref: lonelySource,
      title: null,
      environment: "default",
      env_revision: null,
      repo: null,
      branch: null,
      head_commit: null,
      dirty_at_capture: false,
      taken_at: BASE_NOW - 31 * DAY_MS,
      last_activity_at: null,
    });

    const provider = (
      rig.daemon as unknown as { providers: Map<string, { destroyByRef?: unknown }> }
    ).providers.get("sprites");
    assert.ok(provider);
    const originalDestroy = provider.destroyByRef;
    provider.destroyByRef = undefined;
    try {
      const res = await rig.daemon.reconcileSpritesOnce();
      assert.equal(res.checkpointsExpired, 0);
      assert.ok(rig.daemon.store.sessionCheckpoints.get(TENANT, "ckpt-lonely"), "expired row kept for retry");
    } finally {
      provider.destroyByRef = originalDestroy;
    }
  } finally {
    await rig.close();
  }
});
