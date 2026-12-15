// cac-rekey-tenant CLI tests (ENC-802): run the built CLI as a subprocess
// against a temp data dir and prove flag parsing (including the
// value-swallowing flag case), JSON reports on success and on
// post-commit failure, the resume run, and the cac.json dataDir default.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventStore } from "../src/store.js";

const execFileAsync = promisify(execFile);
const REKEY_CLI = fileURLToPath(new URL("../src/rekey-tenant-cli.js", import.meta.url));

const FROM = "sean";
const TO = "owner-uid-fake";
const SID = "sess-cli-1";

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.CAC_DATA_DIR;
  delete env.CAC_CONFIG;
  delete env.CAC_TENANT_ID;
  return env;
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<CliResult> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [REKEY_CLI, ...args], {
      cwd: opts.cwd,
      env: opts.env ?? cleanEnv(),
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout === undefined ? "" : String(e.stdout),
      stderr: e.stderr === undefined ? "" : String(e.stderr),
    };
  }
}

/** Seed a minimal data dir: one environment, one session, one event. */
function seedCliData(): { dataDir: string; workspacesDir: string; seatWorkdir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-rekey-cli-"));
  const workspacesDir = join(dataDir, "workspaces");
  const seatWorkdir = join(workspacesDir, "tenants", FROM, "sessions", SID, "workspace");
  mkdirSync(seatWorkdir, { recursive: true });
  writeFileSync(join(seatWorkdir, "hello.txt"), "workspace-data");

  const store = new EventStore(join(dataDir, "events.db"));
  store.upsertEnvironment(FROM, "default", "local");
  store.registerSession({
    tenant_id: FROM,
    session_id: SID,
    environment: "default",
    project: "rekey-cli-test",
    provider: "local",
    provider_ref: seatWorkdir,
    workdir: seatWorkdir,
    kind: "run",
  });
  store.appendEvent({
    tenant_id: FROM,
    session_id: SID,
    seq: 1,
    type: "message.posted",
    ts: "2026-12-06T00:00:00.000Z",
    payload: { text: "hello" },
  });
  store.close();
  return { dataDir, workspacesDir, seatWorkdir };
}

function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

test("cac-rekey-tenant --help exits 0 and prints usage", async () => {
  const result = await runCli(["--help"]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /usage: cac-rekey-tenant/);
  assert.match(result.stdout, /--from <tenant>/);
});

test("cac-rekey-tenant requires --from and --to", async () => {
  const seeded = seedCliData();
  try {
    const noFrom = await runCli(["--data-dir", seeded.dataDir, "--to", TO]);
    assert.notEqual(noFrom.code, 0);
    assert.match(noFrom.stderr, /^\[cac-rekey-tenant\] --from is required/m);

    const noTo = await runCli(["--data-dir", seeded.dataDir, "--from", FROM]);
    assert.notEqual(noTo.code, 0);
    assert.match(noTo.stderr, /^\[cac-rekey-tenant\] --to is required/m);
  } finally {
    cleanupDir(seeded.dataDir);
  }
});

test("cac-rekey-tenant rejects a flag-like value for --to and moves no rows (ENC-802)", async () => {
  const seeded = seedCliData();
  try {
    const result = await runCli([
      "--data-dir",
      seeded.dataDir,
      "--from",
      FROM,
      "--to",
      "--dry-run",
    ]);
    assert.notEqual(result.code, 0, "--to --dry-run must not perform a real re-key to tenant --dry-run");
    assert.match(result.stderr, /^\[cac-rekey-tenant\] --to needs a value/m);

    const alsoFlag = await runCli(["--data-dir", seeded.dataDir, "--from", "--to", TO]);
    assert.notEqual(alsoFlag.code, 0);
    assert.match(alsoFlag.stderr, /--from needs a value/);

    const store = new EventStore(join(seeded.dataDir, "events.db"));
    assert.equal(store.listSessions(FROM).length, 1, "source rows untouched");
    assert.deepEqual(store.listSessions("--dry-run"), [], "no rows under the flag-like tenant");
    assert.deepEqual(store.listSessions(TO), []);
    store.close();
    assert.ok(!existsSync(join(seeded.workspacesDir, "tenants", "--dry-run")));
    assert.ok(existsSync(join(seeded.workspacesDir, "tenants", FROM)), "workspace dir untouched");
  } finally {
    cleanupDir(seeded.dataDir);
  }
});

test("cac-rekey-tenant dry run prints JSON with totalRows and moves no rows", async () => {
  const seeded = seedCliData();
  try {
    const result = await runCli([
      "--data-dir",
      seeded.dataDir,
      "--from",
      FROM,
      "--to",
      TO,
      "--dry-run",
    ]);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(report.dryRun, true);
    assert.equal(report.totalRows, 3);
    assert.equal(report.resumed, false);

    const store = new EventStore(join(seeded.dataDir, "events.db"));
    assert.equal(store.listSessions(FROM).length, 1);
    assert.deepEqual(store.listSessions(TO), []);
    store.close();
  } finally {
    cleanupDir(seeded.dataDir);
  }
});

test("cac-rekey-tenant real run succeeds via the CLI on a temp data dir", async () => {
  const seeded = seedCliData();
  try {
    const result = await runCli(["--data-dir", seeded.dataDir, "--from", FROM, "--to", TO]);
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as {
      totalRows: number;
      workspaces: { moved: boolean; pathsUpdated: number } | null;
    };
    assert.equal(report.totalRows, 3);
    assert.equal(report.workspaces?.moved, true);
    assert.equal(report.workspaces?.pathsUpdated, 1);

    const store = new EventStore(join(seeded.dataDir, "events.db"));
    assert.deepEqual(store.listSessions(FROM), []);
    assert.equal(store.listSessions(TO).length, 1);
    store.close();
    assert.ok(existsSync(join(seeded.workspacesDir, "tenants", TO, "sessions", SID, "workspace", "hello.txt")));
    assert.ok(!existsSync(join(seeded.workspacesDir, "tenants", FROM)));
  } finally {
    cleanupDir(seeded.dataDir);
  }
});

test("cac-rekey-tenant honors cac.json dataDir when no flag or env is given", async () => {
  const seeded = seedCliData();
  const cwd = mkdtempSync(join(tmpdir(), "cac-rekey-cli-cwd-"));
  try {
    writeFileSync(join(cwd, "cac.json"), JSON.stringify({ dataDir: seeded.dataDir }));
    const result = await runCli(["--from", FROM, "--to", TO, "--dry-run"], { cwd });
    assert.equal(result.code, 0, result.stderr);
    const report = JSON.parse(result.stdout) as Record<string, unknown>;
    assert.equal(report.totalRows, 3, "data dir came from cac.json in the working directory");

    const emptyCwd = mkdtempSync(join(tmpdir(), "cac-rekey-cli-empty-"));
    try {
      const missing = await runCli(["--from", FROM, "--to", TO, "--dry-run"], { cwd: emptyCwd });
      assert.notEqual(missing.code, 0);
      assert.match(missing.stderr, /\[cac-rekey-tenant\] events database not found:/);
      assert.match(missing.stderr, /\.data/);
    } finally {
      cleanupDir(emptyCwd);
    }
  } finally {
    cleanupDir(cwd);
    cleanupDir(seeded.dataDir);
  }
});

test("cac-rekey-tenant prints the JSON report on rename failure, then resumes on re-run", async () => {
  const seeded = seedCliData();
  const tenantsDir = join(seeded.workspacesDir, "tenants");
  try {
    chmodSync(tenantsDir, 0o555);
    let failed: CliResult;
    try {
      failed = await runCli(["--data-dir", seeded.dataDir, "--from", FROM, "--to", TO]);
    } finally {
      chmodSync(tenantsDir, 0o755);
    }
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /^\[cac-rekey-tenant\] .*renaming the workspace directory failed/m);
    const failedReport = JSON.parse(failed.stdout) as Record<string, unknown>;
    assert.equal(failedReport.totalRows, 3, "stdout carries the partial report despite the failure");

    const resumed = await runCli(["--data-dir", seeded.dataDir, "--from", FROM, "--to", TO]);
    assert.equal(resumed.code, 0, resumed.stderr);
    const resumedReport = JSON.parse(resumed.stdout) as {
      resumed: boolean;
      workspaces: { moved: boolean; resumed: boolean } | null;
    };
    assert.equal(resumedReport.resumed, true);
    assert.equal(resumedReport.workspaces?.moved, true);
    assert.equal(resumedReport.workspaces?.resumed, true);
    assert.ok(existsSync(join(seeded.workspacesDir, "tenants", TO, "sessions", SID, "workspace", "hello.txt")));
  } finally {
    try {
      chmodSync(tenantsDir, 0o755);
    } catch {
      // Cleanup below still reports the real failure if this throws.
    }
    cleanupDir(seeded.dataDir);
  }
});
