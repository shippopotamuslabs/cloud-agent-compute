// Workstream 4: `cac doctor` read-only health checks against mock Sprites/Cloudflare APIs and a local daemon.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { runDoctor } from "../src/doctor.js";

const execFileAsync = promisify(execFile);
const DOCTOR_CLI = fileURLToPath(new URL("../src/doctor-cli.js", import.meta.url));

async function startMockServices(opts?: {
  spritesStatus?: number;
  cfStatus?: number;
  consumers?: { type: string; dead_letter_queue: string }[];
  omitDlqQueue?: boolean;
}): Promise<{
  spritesServer: Server;
  spritesUrl: string;
  cfServer: Server;
  cfUrl: string;
  mutations: string[];
}> {
  const mutations: string[] = [];

  const spritesServer = createServer((req, res) => {
    if (req.method !== "GET") mutations.push(`sprites:${req.method} ${req.url}`);
    const status = opts?.spritesStatus ?? 200;
    res.writeHead(status, { "content-type": "application/json" });
    if (status === 200) res.end(JSON.stringify({ sprites: [{ name: "s1" }], org: {} }));
    else res.end(JSON.stringify({ error: "unauthorized" }));
  });

  const cfServer = createServer((req, res) => {
    if (req.method !== "GET") mutations.push(`cf:${req.method} ${req.url}`);
    const status = opts?.cfStatus ?? 200;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.writeHead(status, { "content-type": "application/json" });
    if (status !== 200) {
      res.end(JSON.stringify({ success: false, errors: [{ code: status, message: "denied" }] }));
      return;
    }
    if (url.pathname.endsWith("/queues")) {
      const queues = [{ queue_id: "q-main", queue_name: "cac-events" }];
      if (!opts?.omitDlqQueue) queues.push({ queue_id: "q-dlq", queue_name: "cac-events-dlq" });
      res.end(JSON.stringify({ success: true, errors: [], result: queues }));
      return;
    }
    if (url.pathname.endsWith("/consumers")) {
      const consumers = opts?.consumers ?? [{ type: "http_pull", dead_letter_queue: "cac-events-dlq" }];
      res.end(JSON.stringify({ success: true, errors: [], result: consumers }));
      return;
    }
    res.end(JSON.stringify({ success: false, errors: [] }));
  });

  await Promise.all([
    new Promise<void>((r) => spritesServer.listen(0, "127.0.0.1", r)),
    new Promise<void>((r) => cfServer.listen(0, "127.0.0.1", r)),
  ]);
  const spritesPort = (spritesServer.address() as { port: number }).port;
  const cfPort = (cfServer.address() as { port: number }).port;
  return {
    spritesServer,
    spritesUrl: `http://127.0.0.1:${spritesPort}`,
    cfServer,
    cfUrl: `http://127.0.0.1:${cfPort}/client/v4`,
    mutations,
  };
}

test("cac doctor passes all 7 checks cleanly and performs zero mutations", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-doctor-ok-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  const mocks = await startMockServices();
  try {
    dash = await startDashboard(daemon, {
      token: "dash-pw",
      port: 0,
      mcp: { server: new McpServer(daemon), token: "mcp-pw" },
    });
    const dashUrl = `http://127.0.0.1:${dash.port}`;
    const env = {
      ...process.env,
      SPRITES_TOKEN: "sprites-tok",
      CAC_CF_ACCOUNT_ID: "acct-1",
      CAC_CF_API_TOKEN: "cf-tok",
      CAC_DASHBOARD_PASSWORD: "dash-pw",
      CAC_MCP_PASSWORD: "mcp-pw",
      CAC_DASHBOARD_URL: dashUrl,
      CAC_SPRITES_API_URL: mocks.spritesUrl,
      CAC_CF_API_URL: mocks.cfUrl,
    };
    const { stdout } = await execFileAsync(process.execPath, [DOCTOR_CLI], { cwd: dataDir, env });
    assert.equal(mocks.mutations.length, 0, "doctor must be read-only");
    for (const check of [
      "sprites-token",
      "cloudflare-token",
      "queue-wiring",
      "daemon-reachable",
      "daemon-dashboard-auth",
      "daemon-mcp-auth",
      "daemon-system",
    ]) {
      assert.match(stdout, new RegExp(`PASS ${check}:`));
    }
    assert.doesNotMatch(stdout, /FAIL /);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    mocks.spritesServer.close();
    mocks.cfServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cac doctor gives specific fix hints on 401 Sprites, 403 Cloudflare, bad queue wiring, and auth/connectivity failures", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-doctor-fail-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  const mocks = await startMockServices({
    spritesStatus: 401,
    cfStatus: 403,
  });
  try {
    dash = await startDashboard(daemon, {
      token: "real-dash-pw",
      port: 0,
      mcp: { server: new McpServer(daemon), token: "real-mcp-pw" },
    });
    const dashUrl = `http://127.0.0.1:${dash.port}`;

    const checks1 = await runDoctor({
      cwd: dataDir,
      dashboardUrl: dashUrl,
      spritesBaseUrl: mocks.spritesUrl,
      cfBaseUrl: mocks.cfUrl,
      env: {
        SPRITES_TOKEN: "fly-token-by-mistake",
        CAC_CF_ACCOUNT_ID: "acct-1",
        CAC_CF_API_TOKEN: "weak-cf-tok",
        CAC_DASHBOARD_PASSWORD: "wrong-dash-pw",
        CAC_MCP_PASSWORD: "wrong-mcp-pw",
      },
    });
    const byName = new Map(checks1.map((c) => [c.name, c]));
    assert.equal(byName.get("sprites-token")?.pass, false);
    assert.match(byName.get("sprites-token")?.hint ?? "", /sprites\.dev\/account/i);
    assert.match(byName.get("sprites-token")?.hint ?? "", /Fly\.io API token/i);

    assert.equal(byName.get("cloudflare-token")?.pass, false);
    assert.match(byName.get("cloudflare-token")?.hint ?? "", /Account > Cloudflare Queues > Edit/);

    assert.equal(byName.get("daemon-reachable")?.pass, true);
    assert.equal(byName.get("daemon-dashboard-auth")?.pass, false);
    assert.match(byName.get("daemon-dashboard-auth")?.hint ?? "", /CAC_DASHBOARD_PASSWORD/);
    assert.equal(byName.get("daemon-mcp-auth")?.pass, false);
    assert.match(byName.get("daemon-mcp-auth")?.hint ?? "", /CAC_MCP_PASSWORD/);

    // CLI exits nonzero when any check fails
    let exitCode = 0;
    let cliOut = "";
    try {
      await execFileAsync(process.execPath, [DOCTOR_CLI, "--url", dashUrl, "--cf-api-url", mocks.cfUrl, "--sprites-api-url", mocks.spritesUrl], {
        cwd: dataDir,
        env: {
          ...process.env,
          SPRITES_TOKEN: "bad",
          CAC_CF_ACCOUNT_ID: "acct-1",
          CAC_CF_API_TOKEN: "bad",
          CAC_DASHBOARD_PASSWORD: "wrong",
          CAC_MCP_PASSWORD: "wrong",
        },
      });
    } catch (err: any) {
      exitCode = err.code ?? 1;
      cliOut = String(err.stdout ?? "");
    }
    assert.notEqual(exitCode, 0);
    assert.match(cliOut, /FAIL sprites-token/);
    assert.match(cliOut, /hint:/);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    mocks.spritesServer.close();
    mocks.cfServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("cac doctor detects missing http_pull consumer or wrong DLQ", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-doctor-wiring-"));
  const mocks = await startMockServices({
    consumers: [{ type: "http_pull", dead_letter_queue: "wrong-dlq" }],
  });
  try {
    const checks = await runDoctor({
      cwd: dataDir,
      dashboardUrl: "http://127.0.0.1:1", // intentionally unreachable
      spritesBaseUrl: mocks.spritesUrl,
      cfBaseUrl: mocks.cfUrl,
      timeoutMs: 2000,
      env: {
        SPRITES_TOKEN: "ok",
        CAC_CF_ACCOUNT_ID: "acct-1",
        CAC_CF_API_TOKEN: "ok",
      },
    });
    const byName = new Map(checks.map((c) => [c.name, c]));
    assert.equal(byName.get("cloudflare-token")?.pass, true);
    assert.equal(byName.get("queue-wiring")?.pass, false);
    assert.match(byName.get("queue-wiring")?.detail ?? "", /wrong-dlq/);
    assert.equal(byName.get("daemon-reachable")?.pass, false);
  } finally {
    mocks.spritesServer.close();
    mocks.cfServer.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
