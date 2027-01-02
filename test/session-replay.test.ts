// Tests for Workstreams 5 & 6:
//  - Async non-blocking session.create (provisioning -> running, tool guard while provisioning, temp script deleted)
//  - Async replay failure & timeout -> VM destroyed, session.failed persisted, wake record fired
//  - Draft-after-publish isolation at session.create (v1 replayed while v2 is drafted/pending)
//  - Provider-mismatch refusal before any VM is created
//  - Mock Sprites (exec delivery) & Fly Machines (config.files) async replay + temp cleanup + failure destroy

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal, tenantPrincipal, type Principal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { makeEntitledGate, waitFor } from "./helpers/dashboard-harness.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";
import { applyExecFileDelivery, execShellFromBody, ndjsonExec, startMockSpritesServer } from "./helpers/mock-sprites.js";
import { sha256Hex } from "../src/store.js";

const TOKEN = "replay-test-token";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function waitForSessionTerminalOrRunning(mcp: McpServer, sessionId: string, timeoutMs = 15_000, principal?: Principal): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = parseTool(await mcp.callTool("session.get_state", { session_id: sessionId }, principal));
    if (st.status !== "provisioning") return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`session ${sessionId} stayed in provisioning past ${timeoutMs}ms`);
}

async function waitForEnvPublished(mcp: McpServer, environment: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = parseTool(await mcp.callTool("env.get", { environment }));
    if (st.status === "published") return st;
    if (st.status !== "publishing") {
      throw new Error(`environment ${environment} failed to publish (status: ${st.status}, error: ${st.last_publish_error?.message})`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`environment ${environment} stayed in publishing past ${timeoutMs}ms`);
}

type Rec = Record<string, unknown>;

/** Typed object result of an MCP tool call (shared). */
async function callJson(mcp: McpServer, name: string, args: Rec = {}): Promise<Rec> {
  const result = await mcp.callTool(name, args);
  const content = Array.isArray(result.content) ? result.content : [];
  const first: unknown = content[0];
  const text = first && typeof first === "object" && "text" in first && typeof first.text === "string" ? first.text : "";
  if (result.isError === true) throw new Error(text);
  const parsed: unknown = JSON.parse(text);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Rec) : {};
}

/** Narrow an unknown value to a Rec ({} when it is not a plain object). */
function asRec(v: unknown): Rec {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
}

function reqStr(r: Rec, k: string): string {
  const v = r[k];
  if (typeof v !== "string") throw new Error(`expected string field ${k}`);
  return v;
}
function optStr(r: Rec, k: string): string | null {
  return typeof r[k] === "string" ? r[k] : null;
}
function reqNum(r: Rec, k: string): number {
  const v = r[k];
  if (typeof v !== "number") throw new Error(`expected numeric field ${k}`);
  return v;
}
function optNum(r: Rec, k: string): number | null {
  return typeof r[k] === "number" ? r[k] : null;
}
function stageList(r: Rec): Rec[] {
  return Array.isArray(r.bootstrap_stages)
    ? r.bootstrap_stages.filter((s): s is Rec => !!s && typeof s === "object" && !Array.isArray(s))
    : [];
}

interface MockSprites {
  server: Server;
  port: number;
  liveSprites: Map<string, { files: Map<string, string>; cleaned: boolean }>;
  forkCalls: { source: string; id: string; new_sprite_name: string }[];
  checkpointCalls: { id: string; comment: string }[];
  execLog: { name: string; shell: string }[];
  deletedNames: string[];
  state: { creates: number; failRunReplay: boolean; forkFail: boolean; checkpointFail: boolean; createBackend: string; sourceBackend: string };
}

/**
 * Daemon-level mock Sprites state on top of the shared mock factory
 * (test/helpers/mock-sprites.ts): the factory owns the create/list/
 * read/delete surface and the generation fields; this wrapper adds
 * the stateful routes the daemon flows exercise (exec file delivery, NDJSON
 * exec for bootstrap replay, setsid keepalive, EXIT probes, temp
 * cleanup, checkpoint create, checkpoint fork). Failure modes are
 * toggled per test via `state`.
 */
async function startMockSprites(): Promise<MockSprites> {
  const liveSprites = new Map<string, { files: Map<string, string>; cleaned: boolean }>();
  const checkpointsBySprite = new Map<string, string[]>();
  const forkCalls: MockSprites["forkCalls"] = [];
  const checkpointCalls: MockSprites["checkpointCalls"] = [];
  let checkpointSeq = 0;
  const execLog: MockSprites["execLog"] = [];
  const deletedNames: string[] = [];
  const state = { creates: 0, failRunReplay: false, forkFail: false, checkpointFail: false, createBackend: "sprites_2", sourceBackend: "sprites_2" };
  const mock = await startMockSpritesServer({
    createBackend: () => state.createBackend,
    spriteBackend: (name) => (liveSprites.has(name) ? state.sourceBackend : null),
    onCreate: (name) => {
      state.creates += 1;
      liveSprites.set(name, { files: new Map(), cleaned: false });
    },
    onDeleteSprite: (name) => {
      deletedNames.push(name);
      liveSprites.delete(name);
    },
    listNames: () => [...liveSprites.keys()],
    extra: ({ req, res, body, url }) => {
      if (req.method === "POST" && url.pathname.endsWith("/checkpoint")) {
        const name = decodeURIComponent(url.pathname.split("/")[3]);
        const parsed = JSON.parse(body) as { id: string; comment: string };
        if (typeof parsed.id === "string" && parsed.id.startsWith("cac-s-")) {
          const list = checkpointsBySprite.get(name) ?? [];
          list.push(parsed.id);
          checkpointsBySprite.set(name, list);
          res.setHeader("Content-Type", "application/x-ndjson");
          res.end(`${JSON.stringify({ data: `ID: ${parsed.id}` })}\n`);
          return true;
        }
        checkpointCalls.push({ id: parsed.id, comment: parsed.comment });
        if (state.checkpointFail) {
          res.statusCode = 500;
          res.end("checkpoint boom");
          return true;
        }
        // The live provider issues its own checkpoint id, distinct from
        // the requested label (ENC-1080 follow-up).
        const providerId = `provider-issued-ckpt-${++checkpointSeq}`;
        const list = checkpointsBySprite.get(name) ?? [];
        list.push(providerId);
        checkpointsBySprite.set(name, list);
        res.setHeader("Content-Type", "application/x-ndjson");
        res.end(`${JSON.stringify({ data: `ID: ${providerId}` })}\n`);
        return true;
      }
      if (req.method === "GET" && url.pathname.endsWith("/checkpoints")) {
        const name = decodeURIComponent(url.pathname.split("/")[3]);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ checkpoints: checkpointsBySprite.get(name) ?? [] }));
        return true;
      }
      if (req.method === "POST" && url.pathname.endsWith("/fork")) {
        const source = decodeURIComponent(url.pathname.split("/")[3]);
        const parsed = JSON.parse(body) as { id: string; new_sprite_name: string };
        forkCalls.push({ source, id: parsed.id, new_sprite_name: parsed.new_sprite_name });
        // Register the forked sprite even on failure: a partial fork
        // the provider must clean up before the daemon falls back.
        liveSprites.set(parsed.new_sprite_name, { files: new Map(), cleaned: false });
        res.setHeader("Content-Type", "application/x-ndjson");
        if (state.forkFail) {
          res.end(`${JSON.stringify({ type: "error", error: "fork exploded" })}\n`);
        } else {
          res.end(`${JSON.stringify({ type: "fork", sprite_name: parsed.new_sprite_name })}\n`);
        }
        return true;
      }
      if (req.method === "POST" && url.pathname.endsWith("/exec")) {
        const name = decodeURIComponent(url.pathname.split("/")[3]);
        const shell = execShellFromBody(body);
        execLog.push({ name, shell });
        const sp = liveSprites.get(name);
        res.setHeader("Content-Type", "application/x-ndjson");
        if (sp && applyExecFileDelivery(sp.files, shell)) {
          res.end(ndjsonExec({}, 0));
          return true;
        }
        if (shell.includes("bash -euo pipefail") && !shell.includes("setsid")) {
          res.end(ndjsonExec({}, state.failRunReplay ? 9 : 0));
        } else if (shell.includes("setsid bash -c")) {
          res.end(ndjsonExec({ stdout: "9001\\n" }, 0));
        } else if (shell.includes('echo "EXIT')) {
          res.end(ndjsonExec({ stdout: `EXIT ${state.failRunReplay ? 9 : 0}\\n` }, 0));
        } else if (shell.includes("tail -c")) {
          res.end(ndjsonExec({ stdout: state.failRunReplay ? "sprite replay error\\n" : "" }, 0));
        } else if (shell.includes("rm -rf --")) {
          if (sp) sp.cleaned = true;
          res.end(ndjsonExec({}, 0));
        } else {
          res.end(ndjsonExec({}, 0));
        }
        return true;
      }
      if (req.method === "DELETE" && url.pathname.includes("/checkpoints/")) {
        res.statusCode = 204;
        res.end();
        return true;
      }
      return false;
    },
  });
  return { server: mock.server, port: mock.port, liveSprites, forkCalls, checkpointCalls, execLog, deletedNames, state };
}

test("async session.create replay: non-blocking provisioning, tool guard, draft isolation, failure/timeout wakes with zero leaked VMs", { timeout: 90_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-replay-local-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    bootstrapTimeoutMs: 600,
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const sessionsDir = join(dataDir, "workspaces", "tenants", "test-tenant", "sessions");

    // 1. Async non-blocking replay + draft-after-publish isolation + temp cleanup
    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "async-env" }));
    const v1Script = [
      "#!/bin/bash",
      "sleep 0.25",
      "echo v1 > version.txt",
      "echo ready > ready.txt",
    ].join("\n");
    const set1 = parseTool(await mcp.callTool("env.set_script", { session_id: setup.session_id, script: v1Script }));
    await mcp.callTool("env.request_approval", { session_id: setup.session_id });
    const app1 = await fetch(`${base}/api/environments/async-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: set1.script_revision, script_sha256: set1.script_sha256 }),
    });
    assert.equal(app1.status, 201);
    await app1.text();
    await mcp.callTool("env.publish", { session_id: setup.session_id });
    await waitForEnvPublished(mcp, "async-env");

    // Draft v2 and request approval (not published): session.create must still replay v1!
    const v2Script = "#!/bin/bash\necho v2 > version.txt\necho v2only > v2.txt\n";
    await mcp.callTool("env.set_script", { session_id: setup.session_id, script: v2Script });
    await mcp.callTool("env.request_approval", { session_id: setup.session_id });

    const createStart = Date.now();
    const created = parseTool(await mcp.callTool("session.create", { environment: "async-env", project: "p1" }));
    const createElapsed = Date.now() - createStart;
    assert.equal(created.status, "provisioning");
    assert.ok(createElapsed < 200, `session.create returned promptly (${createElapsed}ms) without blocking on 250ms script`);

    const duringProv = parseTool(await mcp.callTool("session.get_state", { session_id: created.session_id }));
    assert.equal(duringProv.status, "provisioning");
    const earlyExec: any = await mcp.callTool("session.exec", { session_id: created.session_id, command: "echo hi" });
    assert.equal(earlyExec.isError, true, "tool calls are refused while provisioning");
    assert.match(String(earlyExec.content[0].text), /still provisioning/);

    const readyState = await waitForSessionTerminalOrRunning(mcp, created.session_id);
    assert.equal(readyState.status, "running");
    assert.equal(await parseTool(await mcp.callTool("session.read", { session_id: created.session_id, path: "version.txt" })), "v1\n");
    const noV2 = parseTool(await mcp.callTool("session.exec", { session_id: created.session_id, command: "test ! -e v2.txt" }));
    assert.equal(noV2.exit_code, 0, "draft v2 never leaked into run session");

    // Verify temp bootstrap script and scratch dir are deleted from the session folder
    const sessionParentDir = join(sessionsDir, created.session_id);
    assert.deepEqual(readdirSync(sessionParentDir), ["workspace"], "temp script file and runDir deleted after replay");

    await mcp.callTool("session.stop", { session_id: created.session_id });

    // 2. Async replay failure -> VM destroyed, session.failed recorded, wake fires
    const failFlag = join(dataDir, "run-fail-flag");
    writeFileSync(failFlag, "ok", "utf8");
    const setupFail = parseTool(await mcp.callTool("env.setup_start", { environment: "fail-replay-env" }));
    const failScript = [
      "#!/bin/bash",
      `if [ ! -f '${failFlag}' ]; then`,
      '  printf "replay oops sk-proj-%s\\n" "FakeReplaySecret0123456789abcdef" >&2',
      "  exit 23",
      "fi",
      "echo ok > ok.txt",
    ].join("\n");
    const setFail = parseTool(await mcp.callTool("env.set_script", { session_id: setupFail.session_id, script: failScript }));
    await mcp.callTool("env.request_approval", { session_id: setupFail.session_id });
    const appFail = await fetch(`${base}/api/environments/fail-replay-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: setFail.script_revision, script_sha256: setFail.script_sha256 }),
    });
    assert.equal(appFail.status, 201);
    await appFail.text();
    await mcp.callTool("env.publish", { session_id: setupFail.session_id });
    await waitForEnvPublished(mcp, "fail-replay-env");
    await mcp.callTool("session.stop", { session_id: setupFail.session_id });

    // Flip flag so replay fails on session.create
    unlinkSync(failFlag);
    const failedRun = parseTool(await mcp.callTool("session.create", { environment: "fail-replay-env", project: "fail-run" }));
    assert.equal(failedRun.status, "provisioning");

    const failedState = await waitForSessionTerminalOrRunning(mcp, failedRun.session_id);
    assert.equal(failedState.status, "failed");
    assert.match(failedState.failure?.error ?? "", /exited 23/);
    assert.equal(
      (failedState.failure?.error ?? "").includes("FakeReplaySecret0123456789abcdef"),
      false,
      "session failure redacts secret-shaped stderr",
    );

    // VM destroyed: session dir must not exist
    await waitFor("failed replay VM destroyed", () => !readdirSync(sessionsDir).includes(failedRun.session_id), 15_000);

    // Wake fired through WakeEngine
    const wakes = daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId));
    const failWake = wakes.find((w) => w.session_id === failedRun.session_id && w.condition === "session.failed");
    assert.ok(failWake, "session.failed wake record created on async replay failure");

    // 3. Async replay timeout -> VM destroyed, session.failed recorded, wake fires
    const slowFlag = join(dataDir, "slow-replay-flag");
    const setupTo = parseTool(await mcp.callTool("env.setup_start", { environment: "timeout-replay-env" }));
    const toScript = [
      "#!/bin/bash",
      `if [ -f '${slowFlag}' ]; then`,
      "  sleep 5",
      "fi",
      "echo fast > fast.txt",
    ].join("\n");
    const setTo = parseTool(await mcp.callTool("env.set_script", { session_id: setupTo.session_id, script: toScript }));
    await mcp.callTool("env.request_approval", { session_id: setupTo.session_id });
    const appTo = await fetch(`${base}/api/environments/timeout-replay-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: setTo.script_revision, script_sha256: setTo.script_sha256 }),
    });
    assert.equal(appTo.status, 201);
    await appTo.text();
    await mcp.callTool("env.publish", { session_id: setupTo.session_id });
    await waitForEnvPublished(mcp, "timeout-replay-env");
    await mcp.callTool("session.stop", { session_id: setupTo.session_id });

    writeFileSync(slowFlag, "slow", "utf8");
    const toRun = parseTool(await mcp.callTool("session.create", { environment: "timeout-replay-env" }));
    const toState = await waitForSessionTerminalOrRunning(mcp, toRun.session_id);
    assert.equal(toState.status, "failed");
    assert.match(toState.failure?.error ?? "", /timed out/i);
    assert.ok(
      daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).some((w) => w.session_id === toRun.session_id && w.condition === "session.failed"),
      "wake fires on replay timeout",
    );
    await waitFor("timed-out VM destroyed", () => !readdirSync(sessionsDir).includes(toRun.session_id), 15_000);

    await mcp.callTool("session.stop", { session_id: setup.session_id });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("provider mismatch refuses before VM creation; mock Sprites (exec delivery) and Fly Machines (config.files) async replay + cleanup", { timeout: 60_000 }, async () => {
  const mockSprites = await startMockSprites();
  const liveSprites = mockSprites.liveSprites;
  const liveMachines = new Map<string, { files: Map<string, string>; cleaned: boolean }>();
  let flyCreates = 0;

  let machineSeq = 0;
  const flyServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      const u = new URL(req.url!, "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "POST" && u.pathname === "/v1/apps/cac-app/machines") {
        flyCreates += 1;
        const id = `mach_${++machineSeq}`;
        const files = new Map<string, string>();
        for (const f of (body).config?.files ?? []) {
          files.set(f.guest_path, Buffer.from(f.raw_value, "base64").toString("utf8"));
        }
        liveMachines.set(id, { files, cleaned: false });
        res.end(JSON.stringify({ id, instance_id: `inst_${machineSeq}`, state: "created" }));
      } else if (req.method === "GET" && u.pathname === "/v1/apps/cac-app/machines") {
        res.end(JSON.stringify([...liveMachines.keys()].map((id) => ({ id, state: "started" }))));
      } else if (req.method === "GET" && u.pathname.endsWith("/wait")) {
        res.end(JSON.stringify({ ok: true, state: "started" }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        const id = decodeURIComponent(u.pathname.split("/")[5]);
        const cmd = ((body).command ?? [])[2] ?? "";
        const m = liveMachines.get(id);
        if (cmd.includes("setsid bash -c")) {
          res.end(JSON.stringify({ stdout: "7007\n", stderr: "", exit_code: 0 }));
        } else if (cmd.includes('echo "EXIT')) {
          res.end(JSON.stringify({ stdout: "EXIT 0\n", stderr: "", exit_code: 0 }));
        } else if (cmd.includes("rm -rf --")) {
          if (m) m.cleaned = true;
          res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }));
        } else {
          res.end(JSON.stringify({ stdout: "", stderr: "", exit_code: 0 }));
        }
      } else if (req.method === "DELETE" && u.pathname.startsWith("/v1/apps/cac-app/machines/")) {
        const id = decodeURIComponent(u.pathname.split("/")[5]);
        liveMachines.delete(id);
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });

  await new Promise<void>((r) => flyServer.listen(0, "127.0.0.1", r));
  const flyPort = (flyServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-replay-cloud-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    localProviderEnabled: true,
    spriteCheckpointEnabled: false,
    sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${mockSprites.port}` },
    flyMachines: { token: "fl-tok", app: "cac-app", baseUrl: `http://127.0.0.1:${flyPort}` },
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };

    // Publish on sprites
    const spSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-replay", provider: "sprites" }));
    const spScript = "#!/bin/bash\necho sprite-ready\n";
    const spSet = parseTool(await mcp.callTool("env.set_script", { session_id: spSetup.session_id, script: spScript }));
    await mcp.callTool("env.request_approval", { session_id: spSetup.session_id });
    await fetch(`${base}/api/environments/sp-replay/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: spSet.script_revision, script_sha256: spSet.script_sha256 }),
    }).then((r) => r.text());
    await mcp.callTool("env.publish", { session_id: spSetup.session_id });
    await waitForEnvPublished(mcp, "sp-replay");
    await mcp.callTool("session.stop", { session_id: spSetup.session_id });

    // Provider-mismatch refusal BEFORE creating any VM
    const createsBefore = { spriteCreates: mockSprites.state.creates, flyCreates };
    const mismatchLocal: any = await mcp.callTool("session.create", { environment: "sp-replay", provider: "local" });
    assert.equal(mismatchLocal.isError, true);
    assert.match(String(mismatchLocal.content[0].text), /published for provider sprites, not local/);

    const mismatchFly: any = await mcp.callTool("session.create", { environment: "sp-replay", provider: "fly-machines" });
    assert.equal(mismatchFly.isError, true);
    assert.match(String(mismatchFly.content[0].text), /published for provider sprites, not fly-machines/);
    assert.equal(mockSprites.state.creates, createsBefore.spriteCreates, "no sprite created on mismatch");
    assert.equal(flyCreates, createsBefore.flyCreates, "no fly machine created on mismatch");

    // Mock Sprites async replay success (exec delivery + cleanup)
    const spRun = parseTool(await mcp.callTool("session.create", { environment: "sp-replay" }));
    assert.equal(spRun.status, "provisioning");
    const spReady = await waitForSessionTerminalOrRunning(mcp, spRun.session_id);
    assert.equal(spReady.status, "running");
    assert.equal(liveSprites.size, 1);
    const [spRec] = [...liveSprites.values()];
    assert.equal([...spRec.files.values()][0], spScript, "script delivered via Sprites exec");
    assert.equal(spRec.cleaned, true, "temp bootstrap script deleted on Sprites");
    await mcp.callTool("session.stop", { session_id: spRun.session_id });
    assert.equal(liveSprites.size, 0);

    // Mock Sprites async replay failure -> sprite destroyed + wake fired
    mockSprites.state.failRunReplay = true;
    const spFailRun = parseTool(await mcp.callTool("session.create", { environment: "sp-replay" }));
    const spFailState = await waitForSessionTerminalOrRunning(mcp, spFailRun.session_id);
    assert.equal(spFailState.status, "failed");
    // session.failed is persisted before bootstrap-failure teardown DELETEs the sprite.
    await waitFor("failed replay destroys sprite", () => liveSprites.size === 0, 15_000);
    assert.ok(daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).some((w) => w.session_id === spFailRun.session_id && w.condition === "session.failed"));
    mockSprites.state.failRunReplay = false;

    // Publish + async replay on Fly Machines (config.files + cleanup)
    const flSetup = parseTool(await mcp.callTool("env.setup_start", { environment: "fl-replay", provider: "fly-machines" }));
    const flScript = "#!/bin/bash\necho fly-ready\n";
    const flSet = parseTool(await mcp.callTool("env.set_script", { session_id: flSetup.session_id, script: flScript }));
    await mcp.callTool("env.request_approval", { session_id: flSetup.session_id });
    await fetch(`${base}/api/environments/fl-replay/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: flSet.script_revision, script_sha256: flSet.script_sha256 }),
    }).then((r) => r.text());
    await mcp.callTool("env.publish", { session_id: flSetup.session_id });
    await waitForEnvPublished(mcp, "fl-replay");
    await mcp.callTool("session.stop", { session_id: flSetup.session_id });

    const flRun = parseTool(await mcp.callTool("session.create", { environment: "fl-replay" }));
    assert.equal(flRun.status, "provisioning");
    const flReady = await waitForSessionTerminalOrRunning(mcp, flRun.session_id);
    assert.equal(flReady.status, "running");
    assert.equal(liveMachines.size, 1);
    const [flRec] = [...liveMachines.values()];
    assert.equal([...flRec.files.values()][0], flScript, "script delivered via Fly Machines config.files");
    assert.equal(flRec.cleaned, true, "temp bootstrap script deleted on Fly Machine");
    await mcp.callTool("session.stop", { session_id: flRun.session_id });
    assert.equal(liveMachines.size, 0);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    mockSprites.server.close();
    flyServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("mock Sprites checkpoint restore: happy fork, kill-switch/republish negatives, fork-failure fallback, curated tenant restore, checkpoint recapture (ENC-1080, CAC-111, CAC-112)", { timeout: 120_000 }, async () => {
  const mockSprites = await startMockSprites();
  const { liveSprites, forkCalls, checkpointCalls, execLog, deletedNames } = mockSprites;

  const spritePort = mockSprites.port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-restore-"));
  let daemon: Daemon | null = null;
  let dash: RunningDashboard | null = null;
  const startPhase = async (spriteCheckpointEnabled: boolean) => {
    daemon = new Daemon({
      dataDir,
      tenantId: "test-tenant",
      entitlementGate: makeEntitledGate(),
      usageLedgerGate: alwaysOpenLedgerGate(),
      localProviderEnabled: true,
      spriteCheckpointEnabled,
      sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
      bootstrapPollIntervalMs: 25,
    });
    daemon.start();
    dash = await startDashboard(daemon, { token: TOKEN, port: 0 });
    return { mcp: new McpServer(daemon), dash };
  };
  const stopPhase = async () => {
    if (dash) await dash.close();
    dash = null;
    if (daemon) await daemon.shutdown();
    daemon = null;
  };
  const publishEnv = async (mcp: McpServer, dashPort: number, environment: string, script: string): Promise<string> => {
    const setup = await callJson(mcp, "env.setup_start", { environment, provider: "sprites" });
    const setupId = reqStr(setup, "session_id");
    const set = await callJson(mcp, "env.set_script", { session_id: setupId, script });
    await callJson(mcp, "env.request_approval", { session_id: setupId });
    const app = await fetch(`http://127.0.0.1:${dashPort}/api/environments/${environment}/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ script_revision: reqNum(set, "script_revision"), script_sha256: reqStr(set, "script_sha256") }),
    });
    assert.equal(app.status, 201);
    await app.text();
    await callJson(mcp, "env.publish", { session_id: setupId });
    await waitForEnvPublished(mcp, environment);
    return setupId;
  };
  const bootstrapExecsSince = (since: number) =>
    execLog.slice(since).filter((e) => e.shell.includes("bash -euo pipefail") && !e.shell.includes("setsid"));
  try {
    // (a) Happy restore: checkpointed publish, then session.create forks.
    const script1 = "#!/bin/bash\necho restore-ready\n";
    const sha1 = sha256Hex(script1);
    {
      const { mcp, dash: phaseDash } = await startPhase(true);
      const setupId = await publishEnv(mcp, phaseDash.port, "restore-env", script1);
      const envState = await callJson(mcp, "env.get", { environment: "restore-env" });
      assert.equal(checkpointCalls.length, 1);
      assert.equal(checkpointCalls[0].id, `cac-r1-${sha1}`, "requested id sent to provider");
      assert.equal(optStr(envState, "published_checkpoint_ref"), "provider-issued-ckpt-1", "provider-issued id stored, not the requested label");
      assert.equal(optStr(envState, "published_checkpoint_sha256"), sha1);
      assert.equal(optNum(envState, "published_checkpoint_revision"), 1);
      const ckptSource = reqStr(envState, "published_checkpoint_source_ref");

      const forkMark = forkCalls.length;
      const execMark = execLog.length;
      const created = await callJson(mcp, "session.create", { environment: "restore-env" });
      assert.equal(created.status, "provisioning");
      const createdId = reqStr(created, "session_id");
      const ready: Rec = asRec(await waitForSessionTerminalOrRunning(mcp, createdId));
      assert.equal(ready.status, "running");
      assert.equal(forkCalls.length - forkMark, 1, "fork called exactly once");
      const fork = forkCalls[forkMark];
      assert.equal(fork.source, ckptSource);
      assert.equal(fork.id, "provider-issued-ckpt-1", "fork uses the provider-issued id");
      assert.ok(liveSprites.has(fork.new_sprite_name), "forked session sprite is live");
      assert.equal(bootstrapExecsSince(execMark).length, 0, "no bootstrap script exec on restore");
      const stages = stageList(ready);
      assert.equal(stages.length, 1);
      assert.equal(stages[0].stage, "restore");
      assert.equal(stages[0].exit_code, 0);
      assert.ok(reqNum(stages[0], "duration_ms") >= 0);
      assert.ok(reqNum(stages[0], "end_ms") >= reqNum(stages[0], "start_ms"));
      assert.equal(optNum(ready, "bootstrap_duration_ms"), reqNum(stages[0], "duration_ms"));
      assert.equal(ready.restore_fallback, null, "successful restore records no fallback (ENC-1118)");
      const exec = await callJson(mcp, "session.exec", { session_id: createdId, command: "echo hi" });
      assert.equal(exec.exit_code, 0, "first exec succeeds on restored session");
      await callJson(mcp, "session.stop", { session_id: createdId });
      await callJson(mcp, "session.stop", { session_id: setupId });
      await stopPhase();
    }

    // (d) Kill-switch OFF with a valid checkpoint published: replay, no fork.
    // (b) Republish with the switch OFF clears the fold checkpoint: replay, no fork.
    const script2 = "#!/bin/bash\necho restore-ready-v2\n";
    {
      const { mcp, dash: phaseDash } = await startPhase(false);
      const forkMark = forkCalls.length;
      const execMark = execLog.length;
      const created = await callJson(mcp, "session.create", { environment: "restore-env" });
      const createdId = reqStr(created, "session_id");
      const ready: Rec = asRec(await waitForSessionTerminalOrRunning(mcp, createdId));
      assert.equal(ready.status, "running");
      assert.equal(forkCalls.length, forkMark, "no fork with kill-switch off");
      assert.ok(bootstrapExecsSince(execMark).length > 0, "bootstrap replay exec observed");
      assert.equal(stageList(ready).some((s) => s.stage === "restore"), false);
      await callJson(mcp, "session.stop", { session_id: createdId });

      const priorSource = reqStr(await callJson(mcp, "env.get", { environment: "restore-env" }), "published_checkpoint_source_ref");
      const setupId = await publishEnv(mcp, phaseDash.port, "restore-env", script2);
      const envState = await callJson(mcp, "env.get", { environment: "restore-env" });
      assert.equal(optStr(envState, "published_checkpoint_ref"), null, "kill-switch-off republish clears checkpoint ref");
      assert.equal(optStr(envState, "published_checkpoint_source_ref"), null);
      assert.equal(optStr(envState, "published_checkpoint_sha256"), null);
      assert.equal(optNum(envState, "published_checkpoint_revision"), null);
      // CAC-111: the checkpoint-less publish names its state in env.get
      // and env.list through last_checkpoint_error; the publish itself
      // still succeeded above.
      const ckptErr = asRec(envState.last_checkpoint_error);
      assert.match(optStr(ckptErr, "message") ?? "", /checkpoint capture skipped: checkpoint capture is turned off/, "env.get names the checkpoint-less publish");
      assert.equal(optNum(ckptErr, "script_revision"), 2);
      assert.equal(optStr(ckptErr, "script_sha256"), sha256Hex(script2));
      const listed = (parseTool(await mcp.callTool("env.list", {})) as Rec[]).find((e) => e.name === "restore-env");
      assert.ok(listed, "env.list carries restore-env");
      assert.match(optStr(asRec(listed.last_checkpoint_error), "message") ?? "", /checkpoint capture skipped/, "env.list names the checkpoint-less publish");
      // The skip publish still reaps the superseded checkpoint source.
      await waitFor("superseded checkpoint source reaped on skip publish", () => deletedNames.includes(priorSource));

      const forkMark2 = forkCalls.length;
      const execMark2 = execLog.length;
      const created2 = await callJson(mcp, "session.create", { environment: "restore-env" });
      const created2Id = reqStr(created2, "session_id");
      const ready2: Rec = asRec(await waitForSessionTerminalOrRunning(mcp, created2Id));
      assert.equal(ready2.status, "running");
      assert.equal(forkCalls.length, forkMark2, "no fork after checkpoint-less republish");
      assert.ok(bootstrapExecsSince(execMark2).length > 0, "full replay after republish");
      await callJson(mcp, "session.stop", { session_id: created2Id });
      await callJson(mcp, "session.stop", { session_id: setupId });
      await stopPhase();
    }

    // (c) Fork failure falls back to replay and cleans the partial fork.
    const script3 = "#!/bin/bash\necho restore-ready-v3\n";
    {
      const { mcp, dash: phaseDash } = await startPhase(true);
      const setupId = await publishEnv(mcp, phaseDash.port, "restore-env", script3);
      const envState = await callJson(mcp, "env.get", { environment: "restore-env" });
      assert.equal(optNum(envState, "published_checkpoint_revision"), 3, "checkpointed republish restores the gate");
      assert.equal(checkpointCalls.length, 2, "kill-switch-off republish made no checkpoint call");
      assert.equal(checkpointCalls[1].id, `cac-r3-${sha256Hex(script3)}`, "requested id sent to provider on republish");
      assert.equal(optStr(envState, "published_checkpoint_ref"), "provider-issued-ckpt-2", "republish stores the new provider-issued id");

      mockSprites.state.forkFail = true;
      const forkMark = forkCalls.length;
      const execMark = execLog.length;
      const deleteMark = deletedNames.length;
      const created = await callJson(mcp, "session.create", { environment: "restore-env" });
      const createdId = reqStr(created, "session_id");
      const ready: Rec = asRec(await waitForSessionTerminalOrRunning(mcp, createdId));
      assert.equal(ready.status, "running", "fork-failure session still reaches running via replay");
      assert.equal(forkCalls.length - forkMark, 1, "fork attempted once");
      assert.equal(forkCalls[forkMark].id, "provider-issued-ckpt-2", "fallback fork attempted with the provider-issued id");
      const forkName = forkCalls[forkMark].new_sprite_name;
      assert.ok(deletedNames.slice(deleteMark).includes(forkName), "partial fork cleaned by provider");
      assert.ok(bootstrapExecsSince(execMark).length > 0, "fallback replay exec observed");
      assert.equal(stageList(ready).some((s) => s.stage === "restore"), false, "fallback stages are not restore");
      // ENC-1118: the failed attempt is visible on the session state,
      // not only in telemetry.
      const fallback = asRec(ready.restore_fallback);
      assert.equal(fallback.checkpoint_ref, "provider-issued-ckpt-2", "fallback records the attempted checkpoint");
      assert.ok(typeof fallback.error === "string" && fallback.error.includes("fork exploded"), "fallback records the fork error detail");
      assert.ok(typeof fallback.at === "string" && fallback.at.length > 0, "fallback records a timestamp");
      mockSprites.state.forkFail = false;
      await callJson(mcp, "session.stop", { session_id: createdId });
      // Option A (CAC-118/CAC-119): the replayed run session's sprite is parked
      // with its own session checkpoint until 30d expiry (partial fork was already
      // deleted before replay started).
      assert.equal(liveSprites.has(forkName), true, "parked run session sprite retained under Option A");
      await callJson(mcp, "session.stop", { session_id: setupId });
      await stopPhase();
    }

    // (e) ENC-1123: the checkpoint source reads back as a Sprites 1
    // sprite. Session create fails closed with the generation error:
    // no fork attempt, no replay fallback, no session.
    {
      const { mcp } = await startPhase(true);
      mockSprites.state.sourceBackend = "sprites_1";
      const forkMark = forkCalls.length;
      const execMark = execLog.length;
      await assert.rejects(
        () => callJson(mcp, "session.create", { environment: "restore-env" }),
        /Sprites 2 only.*Turn on Sprites 2/,
        "gen-1 checkpoint source refuses the create with the fix named",
      );
      assert.equal(forkCalls.length, forkMark, "no fork attempted against a Sprites 1 source");
      assert.equal(bootstrapExecsSince(execMark).length, 0, "no replay fallback on a generation failure");
      mockSprites.state.sourceBackend = "sprites_2";
      await stopPhase();
    }

    // (f) CAC-111: a tenant-principal session on a curated environment
    // restores from the operator-published checkpoint through the
    // curated projection — one restore stage, no script stage.
    {
      const { mcp, dash: phaseDash } = await startPhase(true);
      const curatedScript = "#!/bin/bash\necho curated-restore\n";
      const setupId = await publishEnv(mcp, phaseDash.port, "python-documents-data", curatedScript);
      const envState = await callJson(mcp, "env.get", { environment: "python-documents-data" });
      const ckptRef = reqStr(envState, "published_checkpoint_ref");

      const tenant = tenantPrincipal("tenant-cac111");
      const tenantView = parseTool(await mcp.callTool("env.get", { environment: "python-documents-data" }, tenant)) as Rec;
      assert.equal(tenantView.curated, true, "tenant reads the curated projection");
      assert.equal(optStr(tenantView, "published_checkpoint_ref"), ckptRef, "curated projection carries the checkpoint ref");
      assert.equal(optStr(tenantView, "published_checkpoint_sha256"), sha256Hex(curatedScript));
      assert.equal(optNum(tenantView, "published_checkpoint_revision"), 1);

      const forkMark = forkCalls.length;
      const execMark = execLog.length;
      const created = parseTool(await mcp.callTool("session.create", { environment: "python-documents-data" }, tenant)) as Rec;
      assert.equal(created.status, "provisioning");
      const ready: Rec = asRec(await waitForSessionTerminalOrRunning(mcp, reqStr(created, "session_id"), 15_000, tenant));
      assert.equal(ready.status, "running", "tenant curated session reaches running");
      assert.equal(forkCalls.length - forkMark, 1, "tenant session forks the curated checkpoint once");
      assert.equal(forkCalls[forkMark].id, ckptRef, "fork uses the published checkpoint id");
      assert.equal(bootstrapExecsSince(execMark).length, 0, "no bootstrap script exec on curated restore");
      const stages = stageList(ready);
      assert.equal(stages.length, 1, "single bootstrap stage on curated restore");
      assert.equal(stages[0].stage, "restore", "the one stage is restore; no script stage ran");
      await mcp.callTool("session.stop", { session_id: reqStr(created, "session_id") }, tenant);
      await callJson(mcp, "session.stop", { session_id: setupId });
      await stopPhase();
    }

    // (g) CAC-112: recapture replays the published snapshot only and
    // lands a new checkpoint at the same version — no script,
    // revision, or version change.
    {
      const { mcp, dash: phaseDash } = await startPhase(true);
      void phaseDash;
      const before = await callJson(mcp, "env.get", { environment: "restore-env" });
      assert.equal(optNum(before, "version"), 3);
      const beforeRef = reqStr(before, "published_checkpoint_ref");
      const ckptMark = checkpointCalls.length;
      const started = parseTool(await mcp.callTool("env.recapture_checkpoint", { environment: "restore-env" })) as Rec;
      assert.equal(started.status, "publishing");
      assert.equal(optNum(started, "target_version"), 3, "recapture bumps no version");
      assert.equal(optNum(started, "script_revision"), 3);
      assert.equal(optStr(started, "script_sha256"), sha256Hex(script3));
      let settled: Rec = {};
      await waitFor("recapture settled with new checkpoint", async () => {
        settled = await callJson(mcp, "env.get", { environment: "restore-env" });
        return optStr(settled, "published_checkpoint_ref") !== null && optStr(settled, "published_checkpoint_ref") !== beforeRef;
      });
      assert.equal(optNum(settled, "version"), 3, "version unchanged by recapture");
      assert.equal(optNum(settled, "published_script_revision"), 3, "published revision unchanged");
      assert.equal(optStr(settled, "published_script_sha256"), sha256Hex(script3), "published sha unchanged");
      assert.equal(optNum(settled, "published_checkpoint_revision"), 3);
      assert.equal(settled.published_script, before.published_script, "published script unchanged");
      assert.equal(settled.current_script, before.current_script, "current script unchanged");
      assert.equal(optNum(settled, "script_revision"), optNum(before, "script_revision"), "draft revision unchanged");
      assert.equal(settled.last_checkpoint_error, null, "clean recapture carries no checkpoint error");
      assert.equal(checkpointCalls.length - ckptMark, 1, "exactly one capture call");
      assert.equal(checkpointCalls[ckptMark].id, `cac-r3-${sha256Hex(script3)}`, "capture labels the published revision");
      // Guards: unknown env, unpublished default, and a curated slug
      // under a tenant principal (no cross-tenant recapture).
      const tenant = tenantPrincipal("tenant-cac112");
      await assert.rejects(
        async () => { parseTool(await mcp.callTool("env.recapture_checkpoint", { environment: "python-documents-data" }, tenant)); },
        /unknown environment python-documents-data/,
        "tenant cannot recapture a curated slug",
      );
      await assert.rejects(
        async () => { parseTool(await mcp.callTool("env.recapture_checkpoint", { environment: "nope-env-112" })); },
        /unknown environment nope-env-112/,
      );
      await assert.rejects(
        async () => { parseTool(await mcp.callTool("env.recapture_checkpoint", { environment: "default" })); },
        /unknown environment default|is not published/,
        "scriptless default cannot recapture",
      );
      await stopPhase();
    }

    // (h) CAC-112: a failed recapture records last_checkpoint_error
    // and changes nothing else — version and published snapshot stay.
    {
      mockSprites.state.checkpointFail = true;
      const { mcp, dash: phaseDash } = await startPhase(true);
      const failSetupId = await publishEnv(mcp, phaseDash.port, "recap-fail-env", "#!/bin/bash\necho recap-fail\n");
      const pubState = await callJson(mcp, "env.get", { environment: "recap-fail-env" });
      assert.equal(optStr(pubState, "published_checkpoint_ref"), null, "publish itself landed checkpoint-less");
      assert.equal(optNum(pubState, "version"), 1);
      const firstErrAt = optStr(asRec(pubState.last_checkpoint_error), "at");
      parseTool(await mcp.callTool("env.recapture_checkpoint", { environment: "recap-fail-env" }));
      let settled: Rec = {};
      await waitFor("failed recapture recorded a fresh checkpoint error", async () => {
        settled = await callJson(mcp, "env.get", { environment: "recap-fail-env" });
        const errAt = optStr(asRec(settled.last_checkpoint_error), "at");
        return errAt !== null && errAt !== firstErrAt;
      });
      assert.equal(optNum(settled, "version"), 1, "failed recapture bumps no version");
      assert.equal(optStr(settled, "published_checkpoint_ref"), null, "failed recapture stores no checkpoint");
      assert.equal(optNum(asRec(settled.last_checkpoint_error), "script_revision"), 1);
      mockSprites.state.checkpointFail = false;
      await callJson(mcp, "session.stop", { session_id: failSetupId });
      await stopPhase();
    }
  } finally {
    await stopPhase();
    mockSprites.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("Sprites 1 organization: session create fails closed at the create read-back (ENC-1123)", { timeout: 60_000 }, async () => {
  const mockSprites = await startMockSprites();
  mockSprites.state.createBackend = "sprites_1";
  const dataDir = mkdtempSync(join(tmpdir(), "cac-gen1-create-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    localProviderEnabled: true,
    sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${mockSprites.port}` },
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  try {
    const mcp = new McpServer(daemon);
    await assert.rejects(
      () => callJson(mcp, "session.create", { provider: "sprites" }),
      /Sprites 2 only.*Turn on Sprites 2/,
      "a create that lands on Sprites 1 refuses with the one-time fix named",
    );
    assert.equal(mockSprites.state.creates, 1, "one create was attempted");
    assert.equal(mockSprites.liveSprites.size, 0, "the gen-1 sprite was deleted, never used");
    assert.ok(mockSprites.deletedNames.length >= 1, "the provider deleted the gen-1 sprite");
  } finally {
    await daemon.shutdown();
    mockSprites.server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
