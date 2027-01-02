// Tests for asynchronous env.publish:
//  - Prompt return in `publishing` status while slow bootstrap runs in background
//  - Exact-once env.published / env.publish_failed events + WakeEngine wake records
//  - Duplicate env.publish (concurrent & sequential) refused with zero extra VMs
//  - Aborted MCP HTTP request mid-publish still finishes verification once with zero leaked VMs
//  - Identifiable verification VMs + boot-time orphan sweep on daemon restart
//  - Publishing an already-approved environment after a daemon restart

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { sha256Hex } from "../src/store.js";
import { tenantNameSegment } from "../src/providers/sprites.js";
import { execShellFromBody, ndjsonExec } from "./helpers/mock-sprites.js";

const DASH_TOKEN = "async-pub-dash-token";
const MCP_TOKEN = "async-pub-mcp-token";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}



async function waitForPublishSettled(mcp: McpServer, environment: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = parseTool(await mcp.callTool("env.get", { environment }));
    if (st.status !== "publishing") return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`environment ${environment} stayed in publishing past ${timeoutMs}ms`);
}

test("async env.publish returns promptly, tracks publishing state, wakes once on success/failure, and refuses duplicates", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-pub-async-local-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    bootstrapTimeoutMs: 5_000,
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: DASH_TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const headers = { authorization: `Bearer ${DASH_TOKEN}`, "content-type": "application/json" };

    // 1. Slow failing bootstrap: returns promptly, shows publishing, rejects duplicates, wakes once on failure
    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "slow-env" }));
    const gateFile = join(dataDir, "allow-pass");
    const slowScript = [
      "#!/bin/bash",
      "sleep 0.45",
      `if [ ! -f '${gateFile}' ]; then`,
      '  echo "transient failure" >&2',
      "  exit 19",
      "fi",
      "echo ok > ok.txt",
    ].join("\n");
    const setRes = parseTool(await mcp.callTool("env.set_script", { session_id: setup.session_id, script: slowScript }));
    await mcp.callTool("env.request_approval", { session_id: setup.session_id });
    const appRes = await fetch(`${base}/api/environments/slow-env/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(appRes.status, 201);
    await appRes.text();

    // Concurrent duplicate publish calls: first wins, second refuses synchronously
    const started = Date.now();
    const [r1, r2]: [any, any] = await Promise.all([
      mcp.callTool("env.publish", { session_id: setup.session_id }),
      mcp.callTool("env.publish", { session_id: setup.session_id }),
    ]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 250, `env.publish returned promptly (${elapsed}ms) while 450ms bootstrap runs`);

    const p1 = parseTool(r1);
    assert.equal(p1.status, "publishing");
    assert.equal(p1.target_version, 1);
    assert.equal(r2.isError, true, "concurrent duplicate publish is refused");
    assert.match(String(r2.content[0].text), /already publishing/);

    // Sequential duplicate publish and env.set_script while publishing are refused
    const r3: any = await mcp.callTool("env.publish", { session_id: setup.session_id });
    assert.equal(r3.isError, true);
    assert.match(String(r3.content[0].text), /already publishing/);

    const editDuringPub: any = await mcp.callTool("env.set_script", {
      session_id: setup.session_id,
      script: "#!/bin/bash\necho nope\n",
    });
    assert.equal(editDuringPub.isError, true);
    assert.match(String(editDuringPub.content[0].text), /currently publishing/);

    // Folded state and /api/environments show `publishing` while verification is in flight
    const duringPub = parseTool(await mcp.callTool("env.get", { environment: "slow-env" }));
    assert.equal(duringPub.status, "publishing");
    assert.equal(duringPub.publishing?.script_revision, 1);
    assert.equal(duringPub.publishing?.target_version, 1);

    const sessionsDir = join(dataDir, "workspaces", "tenants", "test-tenant", "sessions");
    const verifyEntries = readdirSync(sessionsDir).filter((e) => e.startsWith("verify-"));
    assert.equal(verifyEntries.length, 1, "exactly one identifiable verify- directory created while publishing");

    // Settle on failure -> exactly one env.publish_failed event, one wake, zero verify VMs
    const failedEnv = await waitForPublishSettled(mcp, "slow-env");
    assert.equal(failedEnv.status, "approved");
    assert.equal(failedEnv.publishing, null);
    assert.equal(failedEnv.last_publish_error?.exit_code, 19);
    assert.deepEqual(readdirSync(sessionsDir), [setup.session_id], "verification VM destroyed on failure");

    const envEvsAfterFail = daemon.store.getEnvironmentEvents("test-tenant").filter((e) => e.payload.environment === "slow-env");
    assert.equal(envEvsAfterFail.filter((e) => e.type === "env.publish_started").length, 1);
    assert.equal(envEvsAfterFail.filter((e) => e.type === "env.publish_failed").length, 1);
    assert.equal(envEvsAfterFail.filter((e) => e.type === "env.published").length, 0);

    const wakesAfterFail = daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId));
    const failWakes = wakesAfterFail.filter((w) => w.condition === "env.publish_failed");
    assert.equal(failWakes.length, 1, "exactly one env.publish_failed wake record created");
    assert.equal(failWakes[0].detail.environment, "slow-env");
    assert.equal(failWakes[0].detail.exit_code, 19);
    assert.equal(wakesAfterFail.some((w) => (w.condition as string) === "env.publish_started"), false);

    // 2. Retry succeeds -> exactly one env.published event, one env.published wake, zero verify VMs
    writeFileSync(gateFile, "pass", "utf8");
    const retryRes = parseTool(await mcp.callTool("env.publish", { session_id: setup.session_id }));
    assert.equal(retryRes.status, "publishing");
    const publishedEnv = await waitForPublishSettled(mcp, "slow-env");
    assert.equal(publishedEnv.status, "published");
    assert.equal(publishedEnv.version, 1);
    assert.equal(publishedEnv.publishing, null);
    assert.equal(publishedEnv.last_publish_error, null);
    assert.deepEqual(readdirSync(sessionsDir), [setup.session_id], "verification VM destroyed on success");

    const envEvsAfterOk = daemon.store.getEnvironmentEvents("test-tenant").filter((e) => e.payload.environment === "slow-env");
    assert.equal(envEvsAfterOk.filter((e) => e.type === "env.published").length, 1);
    assert.equal(envEvsAfterOk.filter((e) => e.type === "env.publish_failed").length, 1);

    const wakesAfterOk = daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId));
    const pubWakes = wakesAfterOk.filter((w) => w.condition === "env.published");
    assert.equal(pubWakes.length, 1, "exactly one env.published wake record created");
    assert.equal(pubWakes[0].detail.environment, "slow-env");
    assert.equal(pubWakes[0].detail.version, 1);

    // Re-delivering env.published event via broker produces no duplicate wake
    const pubEv = envEvsAfterOk.find((e) => e.type === "env.published")!;
    await daemon.broker.publish(pubEv);
    await daemon.flushEvents();
    assert.equal(daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).filter((w) => w.condition === "env.published").length, 1);

    await mcp.callTool("session.stop", { session_id: setup.session_id });
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("aborted MCP HTTP request mid-publish still finishes once with zero leaked Sprites VMs", { timeout: 60_000 }, async () => {
  const liveSprites = new Set<string>();
  const checkpointsBySprite = new Map<string, string[]>();
  let verifyCreateCount = 0;
  let verifyGateReleased = false;
  let setupDoneGate = false;

  const spriteServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "POST" && u.pathname === "/v1/sprites") {
        const name = (JSON.parse(body) as { name: string }).name;
        liveSprites.add(name);
        if (name.includes("-verify-")) verifyCreateCount += 1;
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
        const shell = execShellFromBody(body);
        res.setHeader("Content-Type", "application/x-ndjson");
        if (shell.includes("bash -euo pipefail") && !shell.includes("setsid")) {
          if (verifyGateReleased) {
            res.end(ndjsonExec({}, 0));
          } else {
            const iv = setInterval(() => {
              if (verifyGateReleased) {
                clearInterval(iv);
                if (!res.writableEnded) res.end(ndjsonExec({}, 0));
              }
            }, 15);
            res.on("close", () => clearInterval(iv));
          }
        } else if (shell.includes("setsid bash -c")) {
          res.end(ndjsonExec({ stdout: "8181\n" }, 0));
        } else if (shell.includes('echo "EXIT')) {
          res.end(ndjsonExec({ stdout: verifyGateReleased ? "EXIT 0\n" : "RUNNING\n" }, 0));
        } else {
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

  const dataDir = mkdtempSync(join(tmpdir(), "cac-pub-abort-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "sean",
    localProviderEnabled: false,
    spriteCheckpointEnabled: false,
    sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
    bootstrapPollIntervalMs: 25,
  });
  daemon.start();
  await daemon.waitForBootSweep();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, {
      token: DASH_TOKEN,
      port: 0,
      mcp: { server: mcp, token: MCP_TOKEN },
    });
    const base = `http://127.0.0.1:${dash.port}`;

    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "abort-env", provider: "sprites" }));
    const script = "#!/bin/bash\napt-get update && apt-get install -y jq\n";
    const setRes = parseTool(await mcp.callTool("env.set_script", { session_id: setup.session_id, script }));
    await mcp.callTool("env.request_approval", { session_id: setup.session_id });
    const appRes = await fetch(`${base}/api/environments/abort-env/approve`, {
      method: "POST",
      headers: { authorization: `Bearer ${DASH_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ script_revision: setRes.script_revision, script_sha256: setRes.script_sha256 }),
    });
    assert.equal(appRes.status, 201);
    await appRes.text();
    setupDoneGate = true;
    assert.equal(setupDoneGate, true);

    // Call env.publish over HTTP /mcp and destroy the client connection immediately
    // right as the request hits the server, simulating an aborted MCP HTTP request.
    await new Promise<void>((resolve) => {
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "env.publish", arguments: { session_id: setup.session_id } },
      });
      const req = httpRequest(
        `${base}/mcp`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${MCP_TOKEN}`,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.destroy();
          resolve();
        },
      );
      req.on("error", () => resolve());
      req.write(payload);
      req.end();
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 10);
    });

    // Wait until verification sprite is created and environment is in `publishing`
    for (let i = 0; i < 100; i++) {
      const st = daemon.getEnvironmentState("abort-env", ownerBreakglassPrincipal(daemon.tenantId));
      if (st?.status === "publishing" && verifyCreateCount === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(daemon.getEnvironmentState("abort-env", ownerBreakglassPrincipal(daemon.tenantId))?.status, "publishing");
    assert.equal(verifyCreateCount, 1);

    // Verification sprite name carries identifiable verify marker
    const verifyNames = [...liveSprites].filter((n) => n.includes("-verify-"));
    assert.equal(verifyNames.length, 1);
    assert.match(verifyNames[0], /^cac-sean-[a-f0-9]{16}-verify-[a-f0-9]{16}$/);

    // Duplicate call while publishing refuses and spawns no second VM
    const dupRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${MCP_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: { name: "env.publish", arguments: { session_id: setup.session_id } },
      }),
    });
    const dupJson = (await dupRes.json());
    assert.equal(dupJson.result.isError, true);
    assert.match(dupJson.result.content[0].text, /already publishing/);
    assert.equal(verifyCreateCount, 1);

    // Release verification script completion -> lands exactly once, zero verify sprites left
    verifyGateReleased = true;
    const settled = await waitForPublishSettled(mcp, "abort-env");
    assert.equal(settled.status, "published");
    assert.equal(settled.version, 1);
    assert.equal([...liveSprites].filter((n) => n.includes("-verify-")).length, 0, "verification sprite destroyed");
    assert.equal(liveSprites.size, 1, "only setup sprite remains");

    const evs = daemon.store.getEnvironmentEvents("sean").filter((e) => e.payload.environment === "abort-env");
    assert.equal(evs.filter((e) => e.type === "env.published").length, 1);
    assert.equal(evs.filter((e) => e.type === "env.publish_failed").length, 0);
    assert.equal(daemon.listPendingWakes(ownerBreakglassPrincipal(daemon.tenantId)).filter((w) => w.condition === "env.published").length, 1);

    await mcp.callTool("session.stop", { session_id: setup.session_id });
    assert.equal(liveSprites.size, 0);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    spriteServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("boot-time orphan sweep reaps orphaned verification VMs across providers, fails stuck publishing env, and supports post-restart publish", { timeout: 60_000 }, async () => {
  const liveSprites = new Map<string, boolean>([
    // Orphaned verify sprite: the exact name the crashed publish created,
    // derived from its recorded verify session id (ENC-1121 proof).
    [`cac-${tenantNameSegment("sean")}-verify-abcdef0123456789`, true],
    ["cac-sean-1111222233334444", true], // ordinary live sprite (must NOT be touched)
  ]);
  const liveMachines = new Map<string, { name: string; state: string; metadata?: Record<string, string> }>([
    [
      "mach_orphan_verify",
      {
        name: "cac-sean-verify-9999888877776666",
        state: "started",
        metadata: { cac_purpose: "verify", cac_tenant_id: "sean" },
      },
    ],
    [
      "mach_live_session",
      {
        name: "cac-sean-aaaa1111bbbb2222",
        state: "started",
      },
    ],
  ]);

  const spriteServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url!, "http://127.0.0.1");
      if (req.method === "GET" && u.pathname === "/v1/sprites") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ sprites: [...liveSprites.keys()].map((name) => ({ name })), org: null }));
      } else if (req.method === "POST" && u.pathname === "/v1/sprites") {
        const name = (JSON.parse(body) as { name: string }).name;
        liveSprites.set(name, true);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ name, status: "running", backend: "sprites_2" }));
      } else if (req.method === "POST" && u.pathname.endsWith("/exec")) {
        const shell = execShellFromBody(body);
        res.setHeader("Content-Type", "application/x-ndjson");
        if (shell.includes("bash -euo pipefail") && !shell.includes("setsid")) res.end(ndjsonExec({}, 0));
        else if (shell.includes("setsid bash -c")) res.end(ndjsonExec({ stdout: "1234\n" }, 0));
        else if (shell.includes('echo "EXIT')) res.end(ndjsonExec({ stdout: "EXIT 0\n" }, 0));
        else res.end(ndjsonExec({}, 0));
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

  const flyServer: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const u = new URL(req.url!, "http://127.0.0.1");
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && u.pathname === "/v1/apps/cac-app/machines") {
        res.end(
          JSON.stringify(
            [...liveMachines.entries()].map(([id, m]) => ({
              id,
              name: m.name,
              state: m.state,
              config: m.metadata ? { metadata: m.metadata } : {},
            })),
          ),
        );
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

  const dataDir = mkdtempSync(join(tmpdir(), "cac-pub-sweep-"));
  let daemon1: Daemon | null = new Daemon({ dataDir, tenantId: "sean" });
  let daemon2: Daemon | null = null;
  let daemon3: Daemon | null = null;
  try {
    // Pre-seed two environments on daemon1:
    //  - `crashed-env`: left mid-publish (`env.publish_started` with no outcome)
    //  - `restart-ready-env`: left in `approved` state across a daemon restart (like `cac-live-test`)
    daemon1.start();
    await daemon1.waitForBootSweep();
    const mcp1 = new McpServer(daemon1);
    const sCrash = parseTool(await mcp1.callTool("env.setup_start", { environment: "crashed-env" }));
    const crashScript = "#!/bin/bash\necho crash-test\n";
    const crashSha = sha256Hex(crashScript);
    await mcp1.callTool("env.set_script", { session_id: sCrash.session_id, script: crashScript });
    await mcp1.callTool("env.request_approval", { session_id: sCrash.session_id });
    await daemon1.appendEnvDecision("crashed-env", "approved", { script_revision: 1, script_sha256: crashSha }, ownerBreakglassPrincipal(daemon1.tenantId));
    const crashAgent = daemon1.agentFor(sCrash.session_id, ownerBreakglassPrincipal(daemon1.tenantId));
    crashAgent.emitEvent("env.publish_started", {
      environment: "crashed-env",
      provider: "local",
      target_version: 1,
      script_revision: 1,
      script_sha256: crashSha,
      // First 16 hex chars are abcdef0123456789, matching the seeded
      // orphaned sprite name above (ENC-1121 derivation).
      verify_session_id: "abcdef01-2345-6789-abcd-ef0123456789",
    });
    await crashAgent.flushEvents();
    await daemon1.flushEvents();

    const sReady = parseTool(await mcp1.callTool("env.setup_start", { environment: "restart-ready-env" }));
    const readyScript = "#!/bin/bash\necho live-restart-ok\n";
    const readySha = sha256Hex(readyScript);
    await mcp1.callTool("env.set_script", { session_id: sReady.session_id, script: readyScript });
    await mcp1.callTool("env.request_approval", { session_id: sReady.session_id });
    await daemon1.appendEnvDecision("restart-ready-env", "approved", { script_revision: 1, script_sha256: readySha }, ownerBreakglassPrincipal(daemon1.tenantId));
    await daemon1.shutdown();
    daemon1 = null;

    // Create an orphaned local verify-* dir and an ordinary local session dir
    const orphanLocalDir = join(dataDir, "workspaces", "tenants", "sean", "sessions", "verify-orphan-1234", "workspace");
    const keepLocalDir = join(dataDir, "workspaces", "tenants", "sean", "sessions", "keep-session-5678", "workspace");
    mkdirSync(orphanLocalDir, { recursive: true });
    mkdirSync(keepLocalDir, { recursive: true });

    // Boot daemon2 with local + mock sprites + mock fly-machines: boot sweep reaps all 3 orphaned verify VMs
    // and marks `crashed-env` failed back to `approved`.
    daemon2 = new Daemon({
      dataDir,
      tenantId: "sean",
      localProviderEnabled: true,
      sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
      flyMachines: { token: "fl-tok", app: "cac-app", baseUrl: `http://127.0.0.1:${flyPort}` },
      bootstrapPollIntervalMs: 25,
    });
    daemon2.start();
    const sweep = await daemon2.waitForBootSweep();
    assert.equal(sweep.reapedVms, 3, "reaped 1 local + 1 sprite + 1 fly-machine orphaned verification VMs");
    assert.deepEqual(sweep.failedEnvs, ["crashed-env"]);

    // Orphaned VMs gone; normal VMs preserved
    assert.equal(existsSync(join(dataDir, "workspaces", "tenants", "sean", "sessions", "verify-orphan-1234")), false);
    assert.equal(existsSync(keepLocalDir), true, "ordinary local session dir untouched");
    assert.deepEqual([...liveSprites.keys()], ["cac-sean-1111222233334444"]);
    assert.deepEqual([...liveMachines.keys()], ["mach_live_session"]);

    // `crashed-env` is back to `approved` with error and wake record
    const crashedState = daemon2.getEnvironmentState("crashed-env", ownerBreakglassPrincipal(daemon2.tenantId))!;
    assert.equal(crashedState.status, "approved");
    assert.equal(crashedState.publishing, null);
    assert.match(crashedState.last_publish_error?.message ?? "", /interrupted by daemon restart/);
    assert.ok(daemon2.listPendingWakes(ownerBreakglassPrincipal(daemon2.tenantId)).some((w) => w.condition === "env.publish_failed" && w.detail.environment === "crashed-env"));

    // Idempotent second sweep is a no-op
    const sweep2 = await daemon2.sweepOrphanedPublishes();
    assert.equal(sweep2.reapedVms, 0);
    assert.deepEqual(sweep2.failedEnvs, []);

    // Post-restart env.publish on `restart-ready-env` (persisted setup session not in `live`) succeeds
    const mcp2 = new McpServer(daemon2);
    const pubRestarted = parseTool(await mcp2.callTool("env.publish", { session_id: sReady.session_id }));
    assert.equal(pubRestarted.status, "publishing");
    const publishedRestarted = await waitForPublishSettled(mcp2, "restart-ready-env");
    assert.equal(publishedRestarted.status, "published");
    assert.equal(publishedRestarted.version, 1);
    assert.ok(daemon2.listPendingWakes(ownerBreakglassPrincipal(daemon2.tenantId)).some((w) => w.condition === "env.published" && w.detail.environment === "restart-ready-env"));

    await daemon2.shutdown();
    daemon2 = null;

    // Boot daemon3: nothing left to sweep
    daemon3 = new Daemon({
      dataDir,
      tenantId: "sean",
      localProviderEnabled: true,
      sprites: { token: "sp-tok", baseUrl: `http://127.0.0.1:${spritePort}` },
      flyMachines: { token: "fl-tok", app: "cac-app", baseUrl: `http://127.0.0.1:${flyPort}` },
    });
    daemon3.start();
    const sweep3 = await daemon3.waitForBootSweep();
    assert.equal(sweep3.reapedVms, 0);
    assert.deepEqual(sweep3.failedEnvs, []);
  } finally {
    if (daemon1) await daemon1.shutdown();
    if (daemon2) await daemon2.shutdown();
    if (daemon3) await daemon3.shutdown();
    spriteServer.close();
    flyServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
