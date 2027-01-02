// Tests for Sprites attached bootstrap execution, CAC_ENV_BOOTSTRAP_TIMEOUT_MS config,
// and daemon-held background process keepalive.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import { SessionAgent } from "../src/agent.js";
import { LocalBroker } from "../src/broker.js";
import { Outbox } from "../src/outbox.js";
import { loadConfig, formatRedactedConfig } from "../src/config.js";
import { DEFAULT_BOOTSTRAP_TIMEOUT_MS, makeBootstrapFile, runBootstrapScript } from "../src/env-bootstrap.js";
import { createHash } from "node:crypto";
import type { ComputeProvider } from "../src/providers/index.js";
import { LocalProvider } from "../src/providers/local.js";
import { SpritesProvider } from "../src/providers/sprites.js";
import { FlyMachinesProvider } from "../src/providers/fly-machines.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { execShellFromBody, execTimeoutFromBody, ndjsonExec } from "./helpers/mock-sprites.js";
import type { ExecChannel } from "../src/channel.js";
import type { ExecResult } from "../src/types.js";

const DASH_TOKEN = "sprites-attached-dash-token";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}



async function waitUntil(fn: () => Promise<boolean> | boolean, timeoutMs = 15_000, msg = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${msg}`);
}

test("provider strategies and CAC_ENV_BOOTSTRAP_TIMEOUT_MS configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-bs-cfg-"));
  try {
    const local = new LocalProvider(dir, true);
    const sprites = new SpritesProvider({ token: "sp-tok" });
    const fly = new FlyMachinesProvider({ token: "fl-tok", app: "app" });
    assert.equal(local.bootstrapStrategy, "detached");
    assert.equal(local.requiresBackgroundKeepalive, false);
    assert.equal(sprites.bootstrapStrategy, "attached");
    assert.equal(sprites.requiresBackgroundKeepalive, true);
    assert.equal(fly.bootstrapStrategy, "detached");
    assert.equal(fly.requiresBackgroundKeepalive, false);

    const defCfg = loadConfig({ cwd: dir, env: {} });
    assert.equal(defCfg.bootstrapTimeoutMs, DEFAULT_BOOTSTRAP_TIMEOUT_MS);
    assert.equal(defCfg.bootstrapTimeoutMs, 600_000);

    writeFileSync(join(dir, "cac.json"), JSON.stringify({ bootstrapTimeoutMs: 120_000 }));
    const fileCfg = loadConfig({ cwd: dir, env: {} });
    assert.equal(fileCfg.bootstrapTimeoutMs, 120_000);

    const envCfg = loadConfig({ cwd: dir, env: { CAC_ENV_BOOTSTRAP_TIMEOUT_MS: "45000" } });
    assert.equal(envCfg.bootstrapTimeoutMs, 45_000);
    assert.equal((formatRedactedConfig(envCfg) as any).bootstrapTimeoutMs, 45_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sprites bootstrap runs through single attached exec (no setsid, no exit polling) for both publish and session replay, and enforces timeout/abort", { timeout: 60_000 }, async () => {
  const liveSprites = new Set<string>();
  const checkpointsBySprite = new Map<string, string[]>();
  const execCalls: { sprite: string; shell: string; timeoutMs: number | null; aborted: boolean; finished: boolean }[] = [];
  let mode: "hold-release" | "stall-timeout" | "stall-abort" = "hold-release";
  let releaseAttached: (() => void) | null = null;
  let attachedStartedCount = 0;

  const spriteServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/v1/sprites") {
        const name = (JSON.parse(body) as { name: string }).name;
        liveSprites.add(name);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ name, status: "running", backend: "sprites_2" }));
      } else if (req.method === "GET" && u.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: [...liveSprites].map((name) => ({ name })), org: null }));
      } else if (req.method === "POST" && u.pathname.endsWith("/checkpoint")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        const parsed = JSON.parse(body || "{}") as { id?: string };
        const id = parsed.id ?? `mock-ckpt-${Date.now()}`;
        const list = checkpointsBySprite.get(name) ?? [];
        list.push(id);
        checkpointsBySprite.set(name, list);
        res.setHeader("Content-Type", "application/x-ndjson");
        res.end(`${JSON.stringify({ data: `ID: ${id}` })}\n`);
      } else if (req.method === "GET" && u.pathname.endsWith("/checkpoints")) {
        const name = decodeURIComponent(u.pathname.split("/")[3]);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ checkpoints: checkpointsBySprite.get(name) ?? [] }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        const sprite = decodeURIComponent(u.pathname.split("/")[3]);
        const shell = execShellFromBody(body);
        const rec = { sprite, shell, timeoutMs: execTimeoutFromBody(body), aborted: false, finished: false };
        execCalls.push(rec);
        res.setHeader("Content-Type", "application/x-ndjson");

        if (shell.includes("bash -euo pipefail") && !shell.includes("setsid")) {
          attachedStartedCount += 1;
          if (mode === "hold-release") {
            let released = false;
            const finish = () => {
              if (released || res.writableEnded) return;
              released = true;
              rec.finished = true;
              res.end(ndjsonExec({ stdout: ".\n" }, 0));
            };
            releaseAttached = finish;
            req.on("close", () => {
              if (!released) rec.aborted = true;
            });
          } else {
            // Stall until client aborts due to timeout or session.stop:
            // the stream opens with its status event and never finishes.
            res.write(JSON.stringify({ type: "exec_status", status: "running" }) + "\n");
            req.on("close", () => {
              if (!res.writableEnded) rec.aborted = true;
            });
          }
        } else if (shell.includes("tail -c")) {
          res.end(ndjsonExec({ stdout: mode === "stall-timeout" ? "apt-get stalled on mirror\n" : "" }, 0));
        } else {
          rec.finished = true;
          res.end(ndjsonExec({}, 0));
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

  await new Promise<void>((r) => spriteServer.listen(0, "127.0.0.1", r));
  const spritePort = (spriteServer.address() as { port: number }).port;

  const dataDir = mkdtempSync(join(tmpdir(), "cac-sp-attached-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "sean",
    localProviderEnabled: false,
    spriteCheckpointEnabled: false,
    sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
    bootstrapTimeoutMs: 400,
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: DASH_TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${DASH_TOKEN}`, "content-type": "application/json" };

    // 1. Attached publish verification
    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-attached", provider: "sprites" }));
    const script = "#!/bin/bash\napt-get update && apt-get install -y jq\n";
    const setRes = parseTool(await mcp.callTool("env.set_script", { session_id: setup.session_id, script }));
    await mcp.callTool("env.request_approval", { session_id: setup.session_id });
    const appRes = await fetch(`${base}/api/environments/sp-attached/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(appRes.status, 201);
    await appRes.text();

    const pubRes = parseTool(await mcp.callTool("env.publish", { session_id: setup.session_id }));
    assert.equal(pubRes.status, "publishing");

    await waitUntil(() => attachedStartedCount === 1 && releaseAttached !== null, 5_000, "attached publish exec start");
    // While attached exec is held, environment stays in `publishing`
    assert.equal(daemon.getEnvironmentState("sp-attached", ownerBreakglassPrincipal(daemon.tenantId))?.status, "publishing");
    releaseAttached!();
    releaseAttached = null;

    await waitUntil(() => daemon.getEnvironmentState("sp-attached", ownerBreakglassPrincipal(daemon.tenantId))?.status === "published", 5_000, "env published");

    const verifyCalls = execCalls.filter((c) => c.sprite.includes("-verify-"));
    assert.equal(
      verifyCalls.filter((c) => c.shell.includes("bash -euo pipefail")).length,
      1,
      "exactly one attached exec runs the bootstrap script",
    );
    // ENC-1126: the attached exec's request carries the bootstrap's
    // own window to the API (this daemon's 400ms budget + the runner's
    // 5s slack), not the API's 30s default — without the forward, the
    // Sprites 2 server cap kills any run that crosses 30s. The clamp
    // of an over-maximum ask to 600000 is covered in sprites.test.ts.
    const attachedCall = verifyCalls.find((c) => c.shell.includes("bash -euo pipefail"));
    assert.equal(attachedCall?.timeoutMs, 5_400, "attached bootstrap exec forwards its timeout to the API");
    assert.equal(verifyCalls.some((c) => c.shell.includes("setsid")), false, "no setsid detached runner on Sprites");
    assert.equal(verifyCalls.some((c) => c.shell.includes('echo "EXIT')), false, "no EXIT polling on Sprites");
    assert.ok(verifyCalls.some((c) => c.shell.includes("env -i") && c.shell.includes("DEBIAN_FRONTEND=noninteractive")));
    assert.ok(verifyCalls.some((c) => c.shell.includes("rm -rf --")));
    assert.equal(liveSprites.size, 1, "verification sprite destroyed after publish");

    // 2. Attached session.create replay
    const callsBeforeReplay = execCalls.length;
    const created = parseTool(await mcp.callTool("session.create", { environment: "sp-attached", project: "p1" }));
    assert.equal(created.status, "provisioning");

    await waitUntil(() => attachedStartedCount === 2 && releaseAttached !== null, 5_000, "attached replay exec start");
    assert.equal(daemon.getState(created.session_id, ownerBreakglassPrincipal(daemon.tenantId))?.status, "provisioning");
    releaseAttached!();
    releaseAttached = null;

    await waitUntil(() => daemon.getState(created.session_id, ownerBreakglassPrincipal(daemon.tenantId))?.status === "running", 5_000, "session running");
    const replayCalls = execCalls.slice(callsBeforeReplay);
    assert.equal(replayCalls.filter((c) => c.shell.includes("bash -euo pipefail")).length, 1);
    assert.equal(replayCalls.some((c) => c.shell.includes("setsid")), false);
    assert.equal(replayCalls.some((c) => c.shell.includes('echo "EXIT')), false);
    assert.ok(replayCalls.some((c) => c.shell.includes("rm -rf --")));
    await mcp.callTool("session.stop", { session_id: created.session_id });

    // 3. Timeout aborts attached exec and produces session.failed + wake + destroyed sprite
    mode = "stall-timeout";
    const callsBeforeTimeout = execCalls.length;
    const timedOutRun = parseTool(await mcp.callTool("session.create", { environment: "sp-attached", project: "p-to" }));
    await waitUntil(() => daemon.getState(timedOutRun.session_id, ownerBreakglassPrincipal(daemon.tenantId))?.status === "failed", 10_000, "replay timeout");
    const toState = daemon.getState(timedOutRun.session_id, ownerBreakglassPrincipal(daemon.tenantId))!;
    assert.match(toState.failure?.error ?? "", /timed out after 400ms/);
    assert.match(toState.failure?.error ?? "", /apt-get stalled on mirror/);
    assert.ok(daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).some((w) => w.session_id === timedOutRun.session_id && w.condition === "session.failed"));
    await waitUntil(() => liveSprites.size === 1, 5_000, "timed-out replay sprite destroyed");
    assert.equal(liveSprites.size, 1, "timed-out replay sprite destroyed");
    const toAttached = execCalls.slice(callsBeforeTimeout).find((c) => c.shell.includes("bash -euo pipefail"))!;
    assert.equal(toAttached.aborted, true, "attached exec request was aborted on timeout");

    // 4. Timeout on env.publish aborts attached exec, sets env.publish_failed, wakes, and destroys verify sprite
    const callsBeforePubTimeout = execCalls.length;
    const setup2 = parseTool(await mcp.callTool("env.setup_start", { environment: "sp-timeout", provider: "sprites" }));
    const set2 = parseTool(await mcp.callTool("env.set_script", { session_id: setup2.session_id, script: "#!/bin/bash\nsleep 10\n" }));
    await mcp.callTool("env.request_approval", { session_id: setup2.session_id });
    const app2 = await fetch(`${base}/api/environments/sp-timeout/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: set2.script_revision, script_sha256: set2.script_sha256 }),
    });
    assert.equal(app2.status, 201);
    await app2.text();

    await mcp.callTool("env.publish", { session_id: setup2.session_id });
    await waitUntil(() => daemon.getEnvironmentState("sp-timeout", ownerBreakglassPrincipal(daemon.tenantId))?.status === "approved", 10_000, "publish timeout settle");
    const pubToState = daemon.getEnvironmentState("sp-timeout", ownerBreakglassPrincipal(daemon.tenantId))!;
    assert.match(pubToState.last_publish_error?.message ?? "", /timed out after 400ms/);
    assert.ok(daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).some((w) => w.condition === "env.publish_failed" && w.detail.environment === "sp-timeout"));
    const pubToAttached = execCalls.slice(callsBeforePubTimeout).find((c) => c.shell.includes("bash -euo pipefail"))!;
    assert.equal(pubToAttached.aborted, true, "publish attached exec aborted on timeout");

    // 5. session.stop mid-provisioning aborts attached exec promptly
    mode = "stall-abort";
    const abortedRun = parseTool(await mcp.callTool("session.create", { environment: "sp-attached", project: "p-abort" }));
    await waitUntil(() => attachedStartedCount >= 5, 5_000, "stalled abortable replay start");
    const stopStart = Date.now();
    await mcp.callTool("session.stop", { session_id: abortedRun.session_id });
    assert.ok(Date.now() - stopStart < 2_000, "session.stop aborted attached bootstrap promptly");

    await mcp.callTool("session.stop", { session_id: setup.session_id });
    await mcp.callTool("session.stop", { session_id: setup2.session_id });
    assert.equal(liveSprites.size, 0);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    spriteServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("background process keepalive holds one exec while processes run, emits exit/wake automatically, and aborts cleanly on close", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-bg-keepalive-"));
  const broker = new LocalBroker(join(dir, "broker.db"));
  const outbox = new Outbox(broker, "t1", "s1");

  let keepaliveStarted = 0;
  let keepaliveAborted = 0;
  let releaseKeepalive: (() => void) | null = null;
  let proc1Exited = false;
  let proc2Exited = false;
  const pidByCmd = new Map<string, number>();

  const channel: ExecChannel = {
    workdir: "/tmp/mock",
    async run(command: string, opts?: { input?: string; timeout_ms?: number; signal?: AbortSignal }): Promise<ExecResult> {
      if (command.includes("setsid bash -c")) {
        const pid = command.includes("proc1") ? 101 : 202;
        pidByCmd.set(command.includes("proc1") ? "proc1" : "proc2", pid);
        return { stdout: `${pid}\n`, stderr: "", exit_code: 0 };
      }
      if (command.includes("_cac_alive=0")) {
        keepaliveStarted += 1;
        return await new Promise<ExecResult>((resolve, reject) => {
          const onAbort = () => {
            keepaliveAborted += 1;
            releaseKeepalive = null;
            reject(new DOMException("aborted", "AbortError"));
          };
          if (opts?.signal?.aborted) {
            onAbort();
            return;
          }
          opts?.signal?.addEventListener("abort", onAbort, { once: true });
          releaseKeepalive = () => {
            opts?.signal?.removeEventListener("abort", onAbort);
            releaseKeepalive = null;
            resolve({ stdout: ".\n", stderr: "", exit_code: 0 });
          };
        });
      }
      if (command.includes("echo \"EXIT")) {
        // Return exit status per pid check
        if (command.includes(`kill -0 101`)) {
          return { stdout: proc1Exited ? "EXIT 7\n" : "RUNNING\n", stderr: "", exit_code: 0 };
        }
        if (command.includes(`kill -0 202`)) {
          return { stdout: proc2Exited ? "EXIT 0\n" : "RUNNING\n", stderr: "", exit_code: 0 };
        }
      }
      return { stdout: "", stderr: "", exit_code: 0 };
    },
  };

  try {
    const agent = new SessionAgent(channel, outbox, "s1", {
      keepaliveForBackground: true,
      keepaliveSliceMs: 60_000,
      keepalivePollSeconds: 1,
    });

    // Start two background processes: only ONE keepalive exec should be opened.
    const p1 = await agent.exec("proc1", { background: true });
    await waitUntil(() => keepaliveStarted === 1 && releaseKeepalive !== null, 3_000, "first keepalive start");
    const p2 = await agent.exec("proc2", { background: true });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(keepaliveStarted, 1, "second background process shares the active keepalive exec");

    const drainBroker = async () => {
      const deliveries = await broker.receive(50);
      for (const d of deliveries) {
        await broker.ack(d.delivery_id);
      }
      return deliveries.map((d) => d.message);
    };

    // Process 1 exits nonzero while process 2 stays running -> slice finishes, emits exit 7 for p1, renews keepalive for p2.
    proc1Exited = true;
    releaseKeepalive!();
    await waitUntil(() => keepaliveStarted === 2 && releaseKeepalive !== null, 3_000, "renewed keepalive for p2");

    // Verify process.exited for p1 was flushed without calling session.process_list
    await outbox.flush();
    const msgsAfterP1 = await drainBroker();
    const p1ExitEv = msgsAfterP1.find(
      (ev) => ev.type === "process.exited" && ev.payload.process_id === p1.process_id,
    );
    assert.ok(p1ExitEv, "keepalive automatically flushed process.exited for p1");
    assert.equal(p1ExitEv.payload.exit_code, 7);

    // Process 2 exits cleanly -> keepalive exits and does NOT start a third slice
    proc2Exited = true;
    releaseKeepalive!();
    const seenEvents = [...msgsAfterP1];
    await waitUntil(async () => {
      seenEvents.push(...(await drainBroker()));
      return seenEvents.some((ev) => ev.type === "process.exited" && ev.payload.process_id === p2.process_id);
    }, 3_000, "p2 exit flushed");
    assert.equal(keepaliveStarted, 2, "keepalive stops once all background processes exit");

    // Start a third background process and close agent -> aborts keepalive immediately
    proc1Exited = false;
    await agent.exec("proc1", { background: true });
    await waitUntil(() => keepaliveStarted === 3 && releaseKeepalive !== null, 3_000, "third keepalive start");
    await agent.close();
    assert.equal(keepaliveAborted, 1, "agent.close aborts active keepalive exec immediately");
  } finally {
    broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("background exec tool_call.finished carries process_id and foreground exec omits it (ENC-1015)", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-exec-procid-"));
  const broker = new LocalBroker(join(dir, "broker.db"));
  const outbox = new Outbox(broker, "t1", "s-procid");
  const channel: ExecChannel = {
    workdir: "/tmp/mock",
    async run(command: string): Promise<ExecResult> {
      if (command.includes("setsid bash -c")) return { stdout: "4242\n", stderr: "", exit_code: 0 };
      return { stdout: "ok\n", stderr: "", exit_code: 0 };
    },
  };
  try {
    const agent = new SessionAgent(channel, outbox, "s-procid");
    const fg = await agent.exec("ls", {});
    const bg = await agent.exec("sleep 30", { background: true });
    assert.ok(bg.process_id, "background exec returns a process_id");
    assert.equal(fg.process_id, undefined, "foreground exec returns no process_id");
    await outbox.flush();
    const deliveries = await broker.receive(50);
    for (const d of deliveries) await broker.ack(d.delivery_id);
    const finished = deliveries.map((d) => d.message).filter((m) => m.type === "tool_call.finished");
    const bgFinished = finished.find((m) => m.payload.process_id === bg.process_id);
    assert.ok(bgFinished, "background tool_call.finished payload carries process_id");
    assert.equal(bgFinished.payload.tool, "session.exec");
    const fgFinished = finished.find((m) => m.payload.process_id === undefined && m.payload.duration_ms !== undefined);
    const fgPayloads = finished.filter((m) => !("process_id" in m.payload));
    assert.ok(fgPayloads.length >= 1, "foreground tool_call.finished payload omits process_id");
    assert.ok(fgFinished, "a finished payload without process_id exists");
    await agent.close();
  } finally {
    broker.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("attached bootstrap reports a channel-side abort as a timeout, not an exec failure (ENC-1126)", async () => {
  // The channel aborts the attached exec on its own side (its timer
  // fired, or the provider's API cap killed the command and surfaced
  // the kill as an abort): the run ended on a timeout, so the result
  // takes the timedOut shape with exit code 124.
  const script = "#!/bin/bash\necho hi\n";
  const channel: ExecChannel = {
    workdir: "/tmp",
    run: (command: string): Promise<ExecResult> => {
      if (command.includes("env -i")) {
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }
      return Promise.resolve({ stdout: "", stderr: "", exit_code: 0 });
    },
  };
  const provider = { name: "stub", bootstrapStrategy: "attached" } as unknown as ComputeProvider;
  const result = await runBootstrapScript({
    provider,
    providerSession: { provider_ref: "stub", channel, bootstrapFilesDelivered: true },
    script,
    expectedSha256: createHash("sha256").update(script, "utf8").digest("hex"),
    bootstrapFile: makeBootstrapFile(script, "aborttest"),
    nonce: "aborttest",
    timeoutMs: 60_000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.aborted, false);
  assert.equal(result.exitCode, 124);
  assert.match(result.error ?? "", /timed out/);
});
