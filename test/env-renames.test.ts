// Workstream 1: credential renames (CAC_DASHBOARD_PASSWORD, CAC_MCP_PASSWORD)
// with deprecation warnings for old *_TOKEN names, and DEFAULT_TENANT = "default".

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { resolveEnvWithDeprecation } from "../src/env.js";

const execFileAsync = promisify(execFile);
const TYPES_MOD = fileURLToPath(new URL("../src/types.js", import.meta.url));
const HOOK_CLI = fileURLToPath(new URL("../src/hook-cli.js", import.meta.url));
const DAEMON_ENTRY = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("DEFAULT_TENANT defaults to 'default' and honors CAC_TENANT_ID", async () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.CAC_TENANT_ID;
  const { stdout: defOut } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", `import { DEFAULT_TENANT } from ${JSON.stringify(TYPES_MOD)}; console.log(DEFAULT_TENANT);`],
    { env: cleanEnv },
  );
  assert.equal(defOut.trim(), "default");

  const { stdout: overrideOut } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", `import { DEFAULT_TENANT } from ${JSON.stringify(TYPES_MOD)}; console.log(DEFAULT_TENANT);`],
    { env: { ...cleanEnv, CAC_TENANT_ID: "custom-tenant" } },
  );
  assert.equal(overrideOut.trim(), "custom-tenant");
});

test("resolveEnvWithDeprecation: primary wins, deprecated warns once, empty falls back", () => {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);

  assert.equal(
    resolveEnvWithDeprecation({ CAC_DASHBOARD_PASSWORD: "new" }, "CAC_DASHBOARD_PASSWORD", "CAC_DASHBOARD_TOKEN", warn),
    "new",
  );
  assert.equal(warnings.length, 0);

  assert.equal(
    resolveEnvWithDeprecation(
      { CAC_DASHBOARD_PASSWORD: "new", CAC_DASHBOARD_TOKEN: "old" },
      "CAC_DASHBOARD_PASSWORD",
      "CAC_DASHBOARD_TOKEN",
      warn,
    ),
    "new",
  );
  assert.equal(warnings.length, 0, "new name wins with no warning");

  assert.equal(
    resolveEnvWithDeprecation({ CAC_DASHBOARD_TOKEN: "old" }, "CAC_DASHBOARD_PASSWORD", "CAC_DASHBOARD_TOKEN", warn),
    "old",
  );
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /CAC_DASHBOARD_TOKEN/);
  assert.match(warnings[0], /CAC_DASHBOARD_PASSWORD/);
  assert.equal(warnings[0].includes("\n"), false, "one-line deprecation notice");

  warnings.length = 0;
  assert.equal(
    resolveEnvWithDeprecation(
      { CAC_DASHBOARD_PASSWORD: "", CAC_DASHBOARD_TOKEN: "old" },
      "CAC_DASHBOARD_PASSWORD",
      "CAC_DASHBOARD_TOKEN",
      warn,
    ),
    "old",
  );
  assert.equal(warnings.length, 1);

  assert.equal(resolveEnvWithDeprecation({}, "CAC_DASHBOARD_PASSWORD", "CAC_DASHBOARD_TOKEN", warn), undefined);
});

test("hook-cli accepts CAC_DASHBOARD_PASSWORD, warns on CAC_DASHBOARD_TOKEN, and prefers new name", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-rename-hook-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, { token: "pw-secret", port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;

    const cleanEnv = { ...process.env };
    delete cleanEnv.CAC_DASHBOARD_TOKEN;
    delete cleanEnv.CAC_DASHBOARD_PASSWORD;

    // Primary name: succeeds with no deprecation notice.
    const resNew = await execFileAsync(process.execPath, [HOOK_CLI, "--once"], {
      env: { ...cleanEnv, CAC_DASHBOARD_URL: base, CAC_DASHBOARD_PASSWORD: "pw-secret" },
    });
    assert.doesNotMatch(resNew.stderr, /deprecation/i);

    // Deprecated name: succeeds and prints a one-line deprecation notice.
    const resOld = await execFileAsync(process.execPath, [HOOK_CLI, "--once"], {
      env: { ...cleanEnv, CAC_DASHBOARD_URL: base, CAC_DASHBOARD_TOKEN: "pw-secret" },
    });
    const depLines = resOld.stderr.split("\n").filter((l) => l.includes("deprecation"));
    assert.equal(depLines.length, 1);
    assert.match(depLines[0], /CAC_DASHBOARD_TOKEN.*CAC_DASHBOARD_PASSWORD/);

    // Both set: new name wins over wrong old name.
    const resBoth = await execFileAsync(process.execPath, [HOOK_CLI, "--once"], {
      env: {
        ...cleanEnv,
        CAC_DASHBOARD_URL: base,
        CAC_DASHBOARD_PASSWORD: "pw-secret",
        CAC_DASHBOARD_TOKEN: "wrong-old",
      },
    });
    assert.doesNotMatch(resBoth.stderr, /deprecation/i);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("daemon entrypoint accepts new password env names and warns on deprecated *_TOKEN", { timeout: 30_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-rename-daemon-"));
  const cleanEnv = { ...process.env };
  delete cleanEnv.CAC_DASHBOARD_TOKEN;
  delete cleanEnv.CAC_DASHBOARD_PASSWORD;
  delete cleanEnv.CAC_MCP_TOKEN;
  delete cleanEnv.CAC_MCP_PASSWORD;

  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [DAEMON_ENTRY], {
    env: {
      ...cleanEnv,
      CAC_DATA_DIR: dataDir,
      CAC_NO_STDIO: "1",
      CAC_DASHBOARD_PORT: "0",
      CAC_DASHBOARD_TOKEN: "dash-pw",
      CAC_MCP_TOKEN: "mcp-pw",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`daemon did not start: ${stderr}`)), 10_000);
      const check = () => {
        if (stderr.includes("[cac] stdio MCP: disabled")) {
          clearTimeout(t);
          resolve();
        }
      };
      child.stderr.on("data", check);
    });
    assert.match(stderr, /deprecation: CAC_DASHBOARD_TOKEN is deprecated; rename it to CAC_DASHBOARD_PASSWORD/);
    assert.match(stderr, /deprecation: CAC_MCP_TOKEN is deprecated; rename it to CAC_MCP_PASSWORD/);
    const portMatch = stderr.match(/http:\/\/127\.0\.0\.1:(\d+)\//);
    assert.ok(portMatch, `expected dashboard port in stderr: ${stderr}`);
    const port = portMatch[1];

    const dashRes = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { authorization: "Bearer dash-pw" },
    });
    assert.equal(dashRes.status, 200);
    await dashRes.text();

    const mcpRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { authorization: "Bearer mcp-pw", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    await mcpRes.text();
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((r) => child.once("exit", () => r()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});
