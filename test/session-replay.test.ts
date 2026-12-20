// Tests for Workstreams 5 & 6:
//  - Async non-blocking session.create (provisioning -> running, tool guard while provisioning, temp script deleted)
//  - Async replay failure & timeout -> VM destroyed, session.failed persisted, wake record fired
//  - Draft-after-publish isolation at session.create (v1 replayed while v2 is drafted/pending)
//  - Provider-mismatch refusal before any VM is created
//  - Mock Sprites (/fs/write) & Fly Machines (config.files) async replay + temp cleanup + failure destroy

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";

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

function framed(chunks: { stdout?: string; stderr?: string }, exitCode: number): Buffer {
  const parts: Buffer[] = [];
  if (chunks.stdout) parts.push(Buffer.from([0x01]), Buffer.from(chunks.stdout, "utf8"));
  if (chunks.stderr) parts.push(Buffer.from([0x02]), Buffer.from(chunks.stderr, "utf8"));
  parts.push(Buffer.from([0x03, exitCode]));
  return Buffer.concat(parts);
}

async function waitForSessionTerminalOrRunning(mcp: McpServer, sessionId: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = parseTool(await mcp.callTool("session.get_state", { session_id: sessionId }));
    if (st.status !== "provisioning") return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`session ${sessionId} stayed in provisioning past ${timeoutMs}ms`);
}

async function waitUntil(fn: () => boolean, timeoutMs = 15_000, msg = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${msg}`);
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
    const sessionParentDir = join(dataDir, "workspaces", "tenants", "test-tenant", "sessions", created.session_id);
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
    const sessionsDir = join(dataDir, "workspaces", "tenants", "test-tenant", "sessions");
    await waitUntil(() => !readdirSync(sessionsDir).includes(failedRun.session_id), 15_000, "failed replay VM destroyed");
    assert.equal(readdirSync(sessionsDir).includes(failedRun.session_id), false);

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
    await waitUntil(
      () => !readdirSync(join(dataDir, "workspaces", "tenants", "test-tenant", "sessions")).includes(toRun.session_id),
      15_000,
      "timed-out VM destroyed",
    );
    assert.equal(
      readdirSync(join(dataDir, "workspaces", "tenants", "test-tenant", "sessions")).includes(toRun.session_id),
      false,
      "timed-out VM destroyed",
    );

    await mcp.callTool("session.stop", { session_id: setup.session_id });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("provider mismatch refuses before VM creation; mock Sprites (/fs/write) and Fly Machines (config.files) async replay + cleanup", { timeout: 60_000 }, async () => {
  const liveSprites = new Map<string, { files: Map<string, string>; cleaned: boolean }>();
  const liveMachines = new Map<string, { files: Map<string, string>; cleaned: boolean }>();
  let spriteCreates = 0;
  let flyCreates = 0;
  let failSpriteRunReplay = false;

  const spriteServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/v1/sprites") {
        spriteCreates += 1;
        const name = (JSON.parse(body) as { name: string }).name;
        liveSprites.set(name, { files: new Map(), cleaned: false });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ name, status: "running" }));
      } else if (req.method === "GET" && u.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: [...liveSprites.keys()].map((name) => ({ name })), org: null }));
      } else if (req.method === "PUT" && u.pathname.endsWith("/fs/write")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        const path = u.searchParams.get("path") ?? "";
        liveSprites.get(name)?.files.set(path, body);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        const shell = u.searchParams.getAll("cmd")[2] ?? "";
        const sp = liveSprites.get(name);
        res.setHeader("Content-Type", "application/octet-stream");
        if (shell.includes("bash -euo pipefail") && !shell.includes("setsid")) {
          res.end(framed({}, failSpriteRunReplay ? 9 : 0));
        } else if (shell.includes("setsid bash -c")) {
          res.end(framed({ stdout: "9001\n" }, 0));
        } else if (shell.includes('echo "EXIT')) {
          res.end(framed({ stdout: `EXIT ${failSpriteRunReplay ? 9 : 0}\n` }, 0));
        } else if (shell.includes("tail -c")) {
          res.end(framed({ stdout: failSpriteRunReplay ? "sprite replay error\n" : "" }, 0));
        } else if (shell.includes("rm -rf --")) {
          if (sp) sp.cleaned = true;
          res.end(framed({}, 0));
        } else {
          res.end(framed({}, 0));
        }
      } else if (req.method === "DELETE" && u.pathname.startsWith("/v1/sprites/")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        liveSprites.delete(name);
        res.statusCode = 204;
        res.end();
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
  });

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

  await new Promise<void>((r) => spriteServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => flyServer.listen(0, "127.0.0.1", r));
  const spritePort = (spriteServer.address() as { port: number }).port;
  const flyPort = (flyServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-replay-cloud-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    localProviderEnabled: true,
    sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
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
    const createsBefore = { spriteCreates, flyCreates };
    const mismatchLocal: any = await mcp.callTool("session.create", { environment: "sp-replay", provider: "local" });
    assert.equal(mismatchLocal.isError, true);
    assert.match(String(mismatchLocal.content[0].text), /published for provider sprites, not local/);

    const mismatchFly: any = await mcp.callTool("session.create", { environment: "sp-replay", provider: "fly-machines" });
    assert.equal(mismatchFly.isError, true);
    assert.match(String(mismatchFly.content[0].text), /published for provider sprites, not fly-machines/);
    assert.equal(spriteCreates, createsBefore.spriteCreates, "no sprite created on mismatch");
    assert.equal(flyCreates, createsBefore.flyCreates, "no fly machine created on mismatch");

    // Mock Sprites async replay success (/fs/write + cleanup)
    const spRun = parseTool(await mcp.callTool("session.create", { environment: "sp-replay" }));
    assert.equal(spRun.status, "provisioning");
    const spReady = await waitForSessionTerminalOrRunning(mcp, spRun.session_id);
    assert.equal(spReady.status, "running");
    assert.equal(liveSprites.size, 1);
    const [spRec] = [...liveSprites.values()];
    assert.equal([...spRec.files.values()][0], spScript, "script delivered via Sprites /fs/write");
    assert.equal(spRec.cleaned, true, "temp bootstrap script deleted on Sprites");
    await mcp.callTool("session.stop", { session_id: spRun.session_id });
    assert.equal(liveSprites.size, 0);

    // Mock Sprites async replay failure -> sprite destroyed + wake fired
    failSpriteRunReplay = true;
    const spFailRun = parseTool(await mcp.callTool("session.create", { environment: "sp-replay" }));
    const spFailState = await waitForSessionTerminalOrRunning(mcp, spFailRun.session_id);
    assert.equal(spFailState.status, "failed");
    await waitUntil(() => liveSprites.size === 0, 15_000, "failed replay destroys sprite");
    assert.equal(liveSprites.size, 0, "failed replay destroys sprite");
    assert.ok(daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).some((w) => w.session_id === spFailRun.session_id && w.condition === "session.failed"));
    failSpriteRunReplay = false;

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
    spriteServer.close();
    flyServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
