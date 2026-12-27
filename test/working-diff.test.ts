// ENC-1066: session working-diff endpoint. Helper tests drive a real
// git workspace through LocalExecChannel; HTTP tests cover tenant
// scoping, fail-closed errors, and the live daemon read.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { LocalExecChannel, type ExecChannel } from "../src/channel.js";
import {
  WORKING_DIFF_FILE_MAX_BYTES,
  WORKING_DIFF_TOTAL_MAX_BYTES,
  WorkingDiffCaptureError,
  captureWorkingDiff,
  parseNameStatusZ,
  type SessionWorkingDiff,
  type SessionWorkingDiffFile,
} from "../src/working-diff.js";
import type { ExecResult } from "../src/types.js";
import { tenantPrincipal, type Principal } from "../src/principal.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import { fakeGitHubApi } from "./helpers/github-fake.js";
import { makeKeypair } from "./helpers/tenant-vault.js";
import {
  cleanupTestHarness,
  makeTestHarness,
  waitFor,
  type TestDashboardHarness as Harness,
} from "./helpers/dashboard-harness.js";

const SLUG = "shippopotamuslabs/stratum";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

const GIT_SCRIPT = [
  "#!/bin/bash",
  "set -e",
  "printf 'line1\\n' > app.txt",
  "printf 'keep\\n' > gone.txt",
  "git init -q",
  "git add -A",
  "git -c user.email=test@example.com -c user.name=test commit -qm init",
  "",
].join("\n");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function initRepo(): { dir: string; base: string; channel: LocalExecChannel } {
  const dir = mkdtempSync(join(tmpdir(), "cac-working-diff-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "test"]);
  writeFileSync(join(dir, "app.txt"), "line1\n");
  writeFileSync(join(dir, "gone.txt"), "keep\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  const base = git(dir, ["rev-parse", "HEAD"]).trim();
  return { dir, base, channel: new LocalExecChannel(dir) };
}

async function getJson(
  h: Harness,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: unknown; text: string }> {
  const res = await fetch(h.base + path, { headers });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as unknown };
}

function asDiff(body: unknown): SessionWorkingDiff {
  return body as SessionWorkingDiff;
}

function fileByPath(diff: SessionWorkingDiff, path: string): SessionWorkingDiffFile {
  const file = diff.files.find((entry) => entry.path === path);
  assert.ok(file, `missing file ${path}`);
  return file;
}

void test("parseNameStatusZ reads modified, added, deleted, and rename rows", () => {
  const parsed = parseNameStatusZ("M\0app.txt\0A\0new.txt\0D\0gone.txt\0R100\0old.txt\0newname.txt\0");
  assert.deepEqual(parsed, [
    { path: "app.txt", oldPath: null, status: "modified", untracked: false },
    { path: "new.txt", oldPath: null, status: "added", untracked: false },
    { path: "gone.txt", oldPath: null, status: "deleted", untracked: false },
    { path: "newname.txt", oldPath: "old.txt", status: "modified", untracked: false },
  ]);
});

void test("captureWorkingDiff: clean tree reports clean with no files", async () => {
  const repo = initRepo();
  try {
    const diff = await captureWorkingDiff(repo.channel, repo.base, "sess-clean");
    assert.equal(diff.clean, true);
    assert.equal(diff.truncated, false);
    assert.deepEqual(diff.files, []);
    assert.equal(diff.base_sha, repo.base);
    assert.equal(diff.base_ref, repo.base);
    assert.equal(diff.head_sha, repo.base);
    assert.equal(diff.file_max_bytes, WORKING_DIFF_FILE_MAX_BYTES);
    assert.equal(diff.total_max_bytes, WORKING_DIFF_TOTAL_MAX_BYTES);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

void test("captureWorkingDiff: outbox deliverables stay out of the live diff (CAC-95)", async () => {
  const repo = initRepo();
  try {
    mkdirSync(join(repo.dir, "outbox", "nested"), { recursive: true });
    writeFileSync(join(repo.dir, "outbox", "nested", "report.txt"), "deliverable-planted\n");

    const onlyOutbox = await captureWorkingDiff(repo.channel, repo.base, "sess-outbox");
    assert.equal(onlyOutbox.clean, true, "an outbox-only workspace reads clean");
    assert.deepEqual(onlyOutbox.files, []);

    writeFileSync(join(repo.dir, "app.txt"), "line1\nrepo change\n");
    const mixed = await captureWorkingDiff(repo.channel, repo.base, "sess-outbox");
    assert.equal(mixed.clean, false);
    assert.deepEqual(mixed.files.map((f) => f.path), ["app.txt"], "repository work shows, the deliverable does not");
    assert.match(fileByPath(mixed, "app.txt").diff, /\+repo change/);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

void test("captureWorkingDiff: modified, added, and deleted files carry unified diffs", async () => {
  const repo = initRepo();
  try {
    writeFileSync(join(repo.dir, "app.txt"), "line1\nchanged\n");
    writeFileSync(join(repo.dir, "added.txt"), "fresh\n");
    unlinkSync(join(repo.dir, "gone.txt"));
    const diff = await captureWorkingDiff(repo.channel, repo.base, "sess-dirty");
    assert.equal(diff.clean, false);
    assert.equal(diff.truncated, false);
    const modified = fileByPath(diff, "app.txt");
    assert.equal(modified.status, "modified");
    assert.equal(modified.additions, 1);
    assert.match(modified.diff, /\+changed/);
    const added = fileByPath(diff, "added.txt");
    assert.equal(added.status, "added");
    assert.match(added.diff, /\+fresh/);
    const deleted = fileByPath(diff, "gone.txt");
    assert.equal(deleted.status, "deleted");
    assert.match(deleted.diff, /-keep/);
    assert.equal(modified.truncated, false);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

void test("captureWorkingDiff: oversized file diff truncates and says so", async () => {
  const repo = initRepo();
  try {
    writeFileSync(join(repo.dir, "big.txt"), `${"x".repeat(WORKING_DIFF_FILE_MAX_BYTES + 2048)}\n`);
    const diff = await captureWorkingDiff(repo.channel, repo.base, "sess-trunc");
    assert.equal(diff.clean, false);
    assert.equal(diff.truncated, true);
    const big = fileByPath(diff, "big.txt");
    assert.equal(big.truncated, true);
    assert.ok(Buffer.byteLength(big.diff, "utf8") <= WORKING_DIFF_FILE_MAX_BYTES);
    assert.ok(big.diff.length > 0);
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

void test("captureWorkingDiff: missing git fails closed", async () => {
  const repo = initRepo();
  try {
    rmSync(join(repo.dir, ".git"), { recursive: true, force: true });
    await assert.rejects(
      () => captureWorkingDiff(repo.channel, repo.base, "sess-nogit"),
      (err: unknown) => err instanceof WorkingDiffCaptureError && err.code === "workspace_unavailable",
    );
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

class FakeChannel implements ExecChannel {
  readonly workdir = "/fake/workspace";
  commands: string[] = [];
  constructor(private handler: (command: string) => ExecResult | Promise<ExecResult>) {}
  async run(command: string): Promise<ExecResult> {
    this.commands.push(command);
    return this.handler(command);
  }
}

void test("captureWorkingDiff: oversized remote listing fails closed", async () => {
  const sha = "a".repeat(40);
  const channel = new FakeChannel((cmd) => {
    if (cmd.includes("test -d .")) return { stdout: "", stderr: "", exit_code: 0 };
    if (cmd.includes("is-inside-work-tree")) return { stdout: "true\n", stderr: "", exit_code: 0 };
    if (cmd.includes("rev-parse HEAD")) return { stdout: `${sha}\n`, stderr: "", exit_code: 0 };
    if (cmd.includes("cat-file")) return { stdout: "", stderr: "", exit_code: 0 };
    if (cmd.includes("--name-status")) {
      return { stdout: `M\0${"x".repeat(1_000_001)}\0`, stderr: "", exit_code: 0 };
    }
    return { stdout: "", stderr: "", exit_code: 0 };
  });
  await assert.rejects(
    () => captureWorkingDiff(channel, sha, "sess-huge"),
    (err: unknown) => err instanceof WorkingDiffCaptureError && err.code === "git_failed",
  );
});

void test("captureWorkingDiff: truncated listing fails closed", async () => {
  const sha = "a".repeat(40);
  const channel = new FakeChannel((cmd) => {
    if (cmd.includes("test -d .")) return { stdout: "", stderr: "", exit_code: 0 };
    if (cmd.includes("is-inside-work-tree")) return { stdout: "true\n", stderr: "", exit_code: 0 };
    if (cmd.includes("rev-parse HEAD")) return { stdout: `${sha}\n`, stderr: "", exit_code: 0 };
    if (cmd.includes("cat-file")) return { stdout: "", stderr: "", exit_code: 0 };
    if (cmd.includes("--name-status")) {
      return { stdout: "M\0app.txt\0", stderr: "", exit_code: 0, truncated: true };
    }
    return { stdout: "", stderr: "", exit_code: 0 };
  });
  await assert.rejects(
    () => captureWorkingDiff(channel, sha, "sess-cut"),
    (err: unknown) => err instanceof WorkingDiffCaptureError && err.code === "git_failed",
  );
});

void test("captureWorkingDiff: skips unified diffs after the total cap", async () => {
  const repo = initRepo();
  try {
    writeFileSync(join(repo.dir, "one.txt"), `${"a".repeat(200)}\n`);
    writeFileSync(join(repo.dir, "two.txt"), `${"b".repeat(200)}\n`);
    const commands: string[] = [];
    const inner = repo.channel;
    const wrapped: ExecChannel = {
      workdir: inner.workdir,
      run: async (command, opts) => {
        commands.push(command);
        return inner.run(command, opts);
      },
    };
    const diff = await captureWorkingDiff(wrapped, repo.base, "sess-cap", {
      fileMaxBytes: 80,
      totalMaxBytes: 80,
    });
    assert.equal(diff.truncated, true);
    assert.equal(diff.files.length, 2);
    assert.equal(diff.files[0].truncated, true);
    assert.equal(diff.files[1].diff, "");
    assert.equal(diff.files[1].truncated, true);
    const untrackedReads = commands.filter((cmd) => cmd.includes("--no-index"));
    assert.equal(untrackedReads.length, 1, "second untracked file runs no git after the total cap");
  } finally {
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

void test("captureWorkingDiff: probe transport failure is workspace_unavailable", async () => {
  const channel = new FakeChannel(() => {
    throw new Error("sprite exec failed: network");
  });
  await assert.rejects(
    () => captureWorkingDiff(channel, "a".repeat(40), "sess-transport"),
    (err: unknown) => err instanceof WorkingDiffCaptureError && err.code === "workspace_unavailable",
  );
});

void test("captureWorkingDiff: missing workspace fails closed", async () => {
  const missing = mkdtempSync(join(tmpdir(), "cac-working-diff-missing-"));
  rmSync(missing, { recursive: true, force: true });
  const channel = new LocalExecChannel(missing);
  await assert.rejects(
    () => captureWorkingDiff(channel, "a".repeat(40), "sess-missing"),
    (err: unknown) => err instanceof WorkingDiffCaptureError && err.code === "workspace_unavailable",
  );
});

async function publishRepoEnv(h: Harness, principal: Principal, name: string): Promise<void> {
  const daemon = h.daemon;
  const setup = await daemon.startSetupSession({ environment: name, repo: SLUG, principal });
  const scripted = await daemon.setEnvScript(setup.session_id, GIT_SCRIPT, principal);
  await daemon.requestEnvApproval(setup.session_id, principal);
  await daemon.appendEnvDecision(
    name,
    "approved",
    { script_revision: scripted.script_revision, script_sha256: scripted.script_sha256 },
    principal,
  );
  await daemon.publishEnvironment(setup.session_id, principal);
  await waitFor(`publish of ${name}`, () => {
    const s = daemon.store.foldEnvironmentState(principal.tenantId, name);
    return s?.status === "published";
  });
  await daemon.stopSession(setup.session_id, principal).catch(() => undefined);
}

async function makeWorkingDiffHarness(): Promise<Harness> {
  const { privatePem } = makeKeypair();
  return makeTestHarness({
    dataDirPrefix: "cac-enc1066-",
    tenantA: TENANT_A,
    tenantB: TENANT_B,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi([]),
      cloneFn: () => Promise.resolve(),
    },
  });
}

function registerInstallation(h: Harness, tenantId: string, installationId: string): void {
  const stored = h.daemon.store.registerGitHubInstallation(tenantId, {
    installationId,
    accountLogin: tenantId === TENANT_A ? "tenant-a-org" : "tenant-b-org",
    accountId: tenantId === TENANT_A ? "777" : "888",
    createdAt: new Date().toISOString(),
  });
  assert.equal(stored, true, "installation registration stored");
}

void test("GET working-diff: clean, dirty files, tenant isolation, unknown session, truncation", { timeout: 180_000 }, async () => {
  const h = await makeWorkingDiffHarness();
  const principalA = tenantPrincipal(TENANT_A);
  const principalB = tenantPrincipal(TENANT_B);
  try {
    registerInstallation(h, TENANT_A, "555");
    registerInstallation(h, TENANT_B, "666");
    await publishRepoEnv(h, principalA, "diff-env-a");
    await publishRepoEnv(h, principalB, "diff-env-b");

    const createdA = await h.daemon.createSession({ environment: "diff-env-a", project: "alpha", principal: principalA });
    const sidA = createdA.session_id;
    await waitFor("session A running", () => h.daemon.getState(sidA, principalA)?.status === "running");
    await waitFor("session A baseline", () => Boolean(h.daemon.store.getSessionRecord(TENANT_A, sidA)?.diff_base));

    const clean = await getJson(h, `/api/sessions/${sidA}/working-diff`, h.asA);
    assert.equal(clean.status, 200);
    const cleanBody = asDiff(clean.body);
    assert.equal(cleanBody.clean, true);
    assert.deepEqual(cleanBody.files, []);
    assert.equal(cleanBody.truncated, false);
    assert.match(cleanBody.base_sha, /^[0-9a-f]{40}$/);
    assert.equal(cleanBody.base_ref, cleanBody.base_sha);
    assert.equal(cleanBody.session_id, sidA);

    const ignoredTenant = await getJson(
      h,
      `/api/sessions/${sidA}/working-diff?tenantId=${TENANT_B}`,
      h.asA,
    );
    assert.equal(ignoredTenant.status, 200);
    assert.equal(asDiff(ignoredTenant.body).session_id, sidA);

    const agent = h.daemon.agentFor(sidA, principalA);
    await agent.write("app.txt", "line1\nchanged by agent\n");
    await agent.write("added.txt", "fresh file\n");
    await agent.exec("rm gone.txt");
    await h.daemon.flushEvents();

    const dirty = await getJson(h, `/api/sessions/${sidA}/working-diff`, h.asA);
    assert.equal(dirty.status, 200);
    const dirtyBody = asDiff(dirty.body);
    assert.equal(dirtyBody.clean, false);
    const modified = fileByPath(dirtyBody, "app.txt");
    assert.equal(modified.status, "modified");
    assert.match(modified.diff, /\+changed by agent/);
    const added = fileByPath(dirtyBody, "added.txt");
    assert.equal(added.status, "added");
    assert.match(added.diff, /\+fresh file/);
    const deleted = fileByPath(dirtyBody, "gone.txt");
    assert.equal(deleted.status, "deleted");
    assert.match(deleted.diff, /-keep/);

    const createdB = await h.daemon.createSession({ environment: "diff-env-b", project: "beta", principal: principalB });
    const sidB = createdB.session_id;
    await waitFor("session B running", () => h.daemon.getState(sidB, principalB)?.status === "running");
    await waitFor("session B baseline", () => Boolean(h.daemon.store.getSessionRecord(TENANT_B, sidB)?.diff_base));

    const unknown = await getJson(h, "/api/sessions/no-such-session/working-diff", h.asA);
    const cross = await getJson(h, `/api/sessions/${sidB}/working-diff`, h.asA);
    assert.equal(unknown.status, 404);
    assert.equal(cross.status, 404);
    assert.deepEqual(unknown.body, { error: "unknown session" });
    assert.equal(cross.text, unknown.text, "cross-tenant working-diff 404 matches unknown session");

    await agent.write("big.txt", `${"y".repeat(WORKING_DIFF_FILE_MAX_BYTES + 4096)}\n`);
    await h.daemon.flushEvents();
    const truncated = await getJson(h, `/api/sessions/${sidA}/working-diff`, h.asA);
    assert.equal(truncated.status, 200);
    const truncatedBody = asDiff(truncated.body);
    assert.equal(truncatedBody.truncated, true);
    assert.equal(fileByPath(truncatedBody, "big.txt").truncated, true);

    await agent.exec("printf 'not-a-head\\n' > .git/HEAD");
    await h.daemon.flushEvents();
    const gitFailed = await getJson(h, `/api/sessions/${sidA}/working-diff`, h.asA);
    assert.equal(gitFailed.status, 500);
    assert.deepEqual(gitFailed.body, { error: "git diff failed" });

    await agent.exec("rm -rf .git");
    await h.daemon.flushEvents();
    const gitGone = await getJson(h, `/api/sessions/${sidA}/working-diff`, h.asA);
    assert.equal(gitGone.status, 409);
    assert.deepEqual(gitGone.body, { error: "session workspace is unavailable" });

    const malformed = await getJson(h, "/api/sessions/%E0%A4%A/working-diff", h.asA);
    assert.equal(malformed.status, 404);
    assert.deepEqual(malformed.body, { error: "unknown session" });

    await h.daemon.stopSession(sidB, principalB);
    const missing = await getJson(h, `/api/sessions/${sidB}/working-diff`, h.asB);
    assert.equal(missing.status, 409);
    assert.deepEqual(missing.body, { error: "session workspace is unavailable" });
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("GET working-diff: unauthenticated request answers 401", { timeout: 60_000 }, async () => {
  const h = await makeWorkingDiffHarness();
  try {
    const res = await fetch(`${h.base}/api/sessions/any/working-diff`);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized: dashboard auth required" });
  } finally {
    await cleanupTestHarness(h);
  }
});
