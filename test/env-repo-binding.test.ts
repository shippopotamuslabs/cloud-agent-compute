// ENC-1013 slice A: environment repo binding + settle-time git diff
// capture. Covers slug validation, the store migrations, creation
// validation against the fake GitHub API (connect-first and
// accessibility 400s), setup/bootstrap clone wiring through the
// cloneFn seam, baseline capture, settle capture on stop/complete/
// reap paths, capture-failure resilience, and the dashboard create
// route. Channel command shapes are pinned at the repo-binding
// helper level with a fake channel; daemon flows run on the local
// provider with real git.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { EventStore } from "../src/store.js";
import { tenantPrincipal, type Principal } from "../src/principal.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import type { ExecChannel } from "../src/channel.js";
import type { ExecResult } from "../src/types.js";
import {
  RepoBindingValidationError,
  SESSION_DIFF_MAX_BYTES,
  captureBaselineHead,
  captureSessionDiff,
  cloneBoundRepository,
  normalizeRepoSlug,
  validateRepoSlug,
} from "../src/repo-binding.js";
import { fakeGitHubApi, type RecordedGitHubCall } from "./helpers/github-fake.js";
import { makeKeypair } from "./helpers/tenant-vault.js";
import { makeTestHarness, cleanupTestHarness } from "./helpers/dashboard-harness.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";
import { sessionOutboxPath } from "../src/artifact-outbox.js";

const SLUG = "shippopotamuslabs/stratum";
const TENANT = "tenant-a";

class FakeChannel implements ExecChannel {
  readonly workdir = "/fake/workspace";
  commands: string[] = [];
  constructor(
    private handler: (command: string) => ExecResult | Promise<ExecResult>,
  ) {}
  async run(command: string): Promise<ExecResult> {
    this.commands.push(command);
    return this.handler(command);
  }
}

function ok(stdout = ""): ExecResult {
  return { stdout, stderr: "", exit_code: 0 };
}

interface CloneCall {
  repository: string;
  token: string;
  /** Workdir entries visible at clone time (CAC-94: no outbox before clone). */
  workdirEntries: string[];
}

interface TestDaemon {
  daemon: Daemon;
  dataDir: string;
  calls: RecordedGitHubCall[];
  clones: CloneCall[];
  cloneError: Error | null;
  vaultEnv: NodeJS.ProcessEnv;
}

function makeDaemon(): TestDaemon {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-enc1013-"));
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const clones: CloneCall[] = [];
  const holder: TestDaemon = {
    daemon: null as unknown as Daemon,
    dataDir,
    calls,
    clones,
    cloneError: null,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
  };
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: new EntitlementGate({
      client: { check: async () => "entitled" } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi(calls),
      cloneFn: async ({ channel, repository, token }) => {
        clones.push({ repository, token, workdirEntries: readdirSync(channel.workdir) });
        if (holder.cloneError) throw holder.cloneError;
      },
    },
  });
  holder.daemon = daemon;
  daemon.start();
  return holder;
}

async function cleanup(t: TestDaemon): Promise<void> {
  await t.daemon.shutdown().catch(() => undefined);
  rmSync(t.dataDir, { recursive: true, force: true });
}

function registerInstallation(daemon: Daemon, tenantId: string): void {
  const stored = daemon.store.registerGitHubInstallation(tenantId, {
    installationId: "555",
    accountLogin: "tenant-a-org",
    accountId: "777",
    createdAt: new Date().toISOString(),
  });
  assert.equal(stored, true, "installation registration stored");
}

async function waitFor(label: string, check: () => Promise<boolean> | boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const GIT_SCRIPT = [
  "#!/bin/bash",
  "set -e",
  "printf 'line1\\n' > app.txt",
  "git init -q",
  "git add -A",
  "git -c user.email=test@example.com -c user.name=test commit -qm init",
  "",
].join("\n");

/** Setup session + script + approval + publish for a repo-bound env named `name`. */
async function publishRepoEnv(t: TestDaemon, principal: Principal, name: string): Promise<void> {
  const daemon = t.daemon;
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

test("slug validation: strict owner/name shape, blanks unbound", () => {
  assert.equal(normalizeRepoSlug(undefined), null);
  assert.equal(normalizeRepoSlug(null), null);
  assert.equal(normalizeRepoSlug("   "), null);
  assert.equal(normalizeRepoSlug("  octocat/hello-world  "), "octocat/hello-world");
  for (const good of ["a/b", "A1/x.y_z-2", "owner-name/repo.js", "o/r_1"]) {
    assert.equal(validateRepoSlug(good), good, `${good} accepted`);
  }
  for (const bad of [
    "noslash",
    "a/b/c",
    "/repo",
    "owner/",
    "-owner/repo",
    "owner-/repo",
    "owner--x/repo",
    "owner/.repo",
    "owner/repo.",
    "owner/repo-",
    "owner/repo..x",
    "owner/re po",
    "owner/repo!",
    "own er/repo",
    `${"a".repeat(40)}/repo`,
    `owner/${"r".repeat(101)}`,
  ]) {
    assert.throws(() => validateRepoSlug(bad), RepoBindingValidationError, `${bad} rejected`);
  }
  assert.throws(() => normalizeRepoSlug(42), RepoBindingValidationError);
});

test("cloneBoundRepository: token clone then remote scrub, skip when .git present, failure redacts", async () => {
  const present = new FakeChannel(() => ok("present\n"));
  await cloneBoundRepository(present, SLUG, "tok-secret-1");
  assert.deepEqual(present.commands, ["test -e .git && echo present || echo absent"]);

  const absent = new FakeChannel((cmd) => (cmd.startsWith("test -e") ? ok("absent\n") : ok("")));
  await cloneBoundRepository(absent, SLUG, "tok-secret-1");
  assert.equal(absent.commands.length, 3);
  assert.match(absent.commands[1], /git clone --quiet 'https:\/\/x-access-token:tok-secret-1@github\.com\/shippopotamuslabs\/stratum\.git' \.$/);
  assert.equal(absent.commands[2], "git remote set-url origin 'https://github.com/shippopotamuslabs/stratum.git'");

  const failing = new FakeChannel((cmd) =>
    cmd.startsWith("test -e")
      ? ok("absent\n")
      : { stdout: "", stderr: "fatal: unable to access 'https://x-access-token:tok-secret-1@github.com/x.git/': 401", exit_code: 128 },
  );
  await assert.rejects(() => cloneBoundRepository(failing, SLUG, "tok-secret-1"), (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    assert.match(msg, /could not clone repository shippopotamuslabs\/stratum/);
    assert.equal(msg.includes("tok-secret-1"), false, "token never surfaces in the clone error");
    return true;
  });
  assert.equal(failing.commands.length, 2, "no scrub attempted after a failed clone");
});

test("baseline and diff helpers: sha parsing, cached-first diff, fallback, truncation cap", async () => {
  const sha = "a".repeat(40);
  const head = new FakeChannel(() => ok(`${sha}\n`));
  assert.equal(await captureBaselineHead(head), sha);
  assert.equal(await captureBaselineHead(new FakeChannel(() => ok("not-a-sha\n"))), null);
  assert.equal(await captureBaselineHead(new FakeChannel(() => ({ stdout: "", stderr: "fatal", exit_code: 128 }))), null);

  const cached = new FakeChannel((cmd) => (cmd.includes("diff --cached") ? ok("diff --git a/f b/f\n+new\n") : ok("")));
  const cap1 = await captureSessionDiff(cached, sha);
  assert.deepEqual(cap1, { base: sha, diff: "diff --git a/f b/f\n+new\n", truncated: false });
  // CAC-95: the outbox pathspec exclusion rides every capture command.
  assert.equal(cached.commands[0], "git add -A -- . ':(exclude)outbox'");
  assert.match(cached.commands[1], /git diff --cached --no-color/);
  assert.match(cached.commands[1], /-- \. ':\(exclude\)outbox'$/);

  const fallback = new FakeChannel((cmd) =>
    cmd.includes("diff --cached") ? { stdout: "", stderr: "bad", exit_code: 129 } : ok("fallback-diff\n"),
  );
  const cap2 = await captureSessionDiff(fallback, sha);
  assert.equal(cap2.diff, "fallback-diff\n");
  assert.equal(fallback.commands.length, 3);

  const big = "x".repeat(SESSION_DIFF_MAX_BYTES + 4096);
  const capped = await captureSessionDiff(new FakeChannel(() => ok(big)), sha);
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(capped.diff, "utf8") <= SESSION_DIFF_MAX_BYTES);

  await assert.rejects(() => captureSessionDiff(new FakeChannel(() => ok("")), "not hex!"), /invalid diff baseline/);
});

test("store migration: pre-ENC-1013 tables gain repo and diff_base columns, old rows null", () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-enc1013-migrate-"));
  const path = join(dir, "events.db");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE environments (
        tenant_id TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL,
        checkpoint_ref TEXT, setup_script TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, name)
      );
      CREATE TABLE sessions (
        tenant_id TEXT NOT NULL, session_id TEXT NOT NULL, environment TEXT, project TEXT,
        provider TEXT NOT NULL, provider_ref TEXT, workdir TEXT,
        kind TEXT NOT NULL DEFAULT 'run', title TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, session_id)
      );
    `);
    raw.prepare(`INSERT INTO environments (tenant_id, name, provider, checkpoint_ref, setup_script, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run("t1", "old-env", "local", null, null, "2026-12-01T00:00:00.000Z");
    raw.prepare(`INSERT INTO sessions (tenant_id, session_id, environment, project, provider, provider_ref, workdir, kind, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run("t1", "old-session", "old-env", "p", "local", null, "/tmp/ws", "run", null, "2026-12-01T00:00:00.000Z");
    raw.close();

    const store = new EventStore(path);
    try {
      assert.equal(store.getEnvironment("t1", "old-env")!.repo, null, "old env row reads repo null");
      assert.equal(store.foldEnvironmentState("t1", "old-env")!.repo, null, "folded env reads repo null");
      assert.equal(store.getSessionRecord("t1", "old-session")!.diff_base, null, "old session diff_base null");
      assert.equal(store.getSessionRecord("t1", "old-session")!.head_branch, null, "old session head_branch null");
      store.upsertEnvironment("t1", "bound-env", "local", null, null, SLUG);
      assert.equal(store.getEnvironment("t1", "bound-env")!.repo, SLUG);
      assert.equal(store.foldEnvironmentState("t1", "bound-env")!.repo, SLUG, "fold seeds repo from the registry row");
      store.registerSession({
        tenant_id: "t1", session_id: "based-session", environment: "bound-env", project: "p",
        provider: "local", provider_ref: "/tmp/ws2", workdir: "/tmp/ws2", kind: "run",
      });
      store.setSessionDiffBase("t1", "based-session", "b".repeat(40));
      assert.equal(store.getSessionRecord("t1", "based-session")!.diff_base, "b".repeat(40));
    } finally {
      store.close();
    }
    const check = new DatabaseSync(path, { readOnly: true });
    const envCols = check.prepare(`PRAGMA table_info(environments)`).all() as unknown as { name: string }[];
    const sessCols = check.prepare(`PRAGMA table_info(sessions)`).all() as unknown as { name: string }[];
    check.close();
    assert.ok(envCols.some((c) => c.name === "repo"), "repo column migrated in");
    assert.ok(sessCols.some((c) => c.name === "diff_base"), "diff_base column migrated in");
    assert.ok(sessCols.some((c) => c.name === "head_branch"), "head_branch column migrated in");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("creation validation: bad slug, missing installation, inaccessible repo, then success carries repo", async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    await assert.rejects(
      () => t.daemon.startSetupSession({ environment: "bad-slug-env", repo: "not a slug", principal }),
      /invalid repository slug/,
    );
    await assert.rejects(
      () => t.daemon.startSetupSession({ environment: "no-install-env", repo: SLUG, principal }),
      /Connect GitHub on the Account page before binding a repository/,
    );
    assert.equal(t.daemon.store.getEnvironment(TENANT, "no-install-env"), null, "refused creations write no env row");

    registerInstallation(t.daemon, TENANT);
    await assert.rejects(
      () => t.daemon.startSetupSession({ environment: "inaccessible-env", repo: "other/secret-slug", principal }),
      /not accessible with the connected GitHub App installation/,
    );

    const started = await t.daemon.startSetupSession({ environment: "bound-env", repo: SLUG, principal });
    assert.equal(started.repo, SLUG);
    assert.equal(t.clones.length, 1, "clone ran once at setup start");
    assert.equal(t.clones[0].repository, SLUG);
    assert.equal(t.clones[0].token, "fake-minted-token");
    assert.deepEqual(t.clones[0].workdirEntries, [], "setup clone observed an empty workdir");
    const listed = t.daemon.listEnvironmentStates(principal);
    assert.equal(listed.find((e) => e.name === "bound-env")!.repo, SLUG, "list summary carries repo");
    assert.equal(t.daemon.getEnvironmentState("bound-env", principal)!.repo, SLUG, "detail carries repo");

    // Restating the stored binding on a later setup pass is a no-op;
    // a different slug is refused plainly.
    await assert.rejects(
      () => t.daemon.startSetupSession({ environment: "bound-env", repo: "other/thing", principal }),
      /already exists; its repository binding is set when the environment is created/,
    );
    await assert.rejects(
      () => t.daemon.startSetupSession({ environment: "bound-env", principal }),
      /already live/,
      "stored-binding setup pass reaches the live-session guard",
    );
    await t.daemon.stopSession(started.session_id, principal);
  } finally {
    await cleanup(t);
  }
});

test("clone failure at setup start fails the setup plainly and leaves no live session", async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    t.cloneError = new Error("could not clone repository shippopotamuslabs/stratum: fatal: repository not found");
    await assert.rejects(
      () => t.daemon.startSetupSession({ environment: "clone-fail-env", repo: SLUG, principal }),
      /could not clone repository/,
    );
    const live = t.daemon.listSessionStates(principal).filter((s) => s.environment === "clone-fail-env");
    assert.equal(live.every((s) => !t.daemon.isSessionLive(s.session_id, principal)), true, "no live setup session remains");
  } finally {
    await cleanup(t);
  }
});

test("MCP env.setup_start forwards repo and env.list carries it", async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    const mcp = new McpServer(t.daemon);
    const parse = (r: Record<string, unknown>): any => JSON.parse((r.content as { text: string }[])[0].text);
    const started = parse(await mcp.callTool("env.setup_start", { environment: "mcp-bound-env", repo: SLUG }, principal));
    assert.equal(started.repo, SLUG);
    const listed = parse(await mcp.callTool("env.list", {}, principal)) as any[];
    assert.equal(listed.find((e) => e.name === "mcp-bound-env").repo, SLUG);
    const refused = await mcp.callTool("env.setup_start", { environment: "mcp-bad-env", repo: "bad slug" }, principal);
    assert.equal(refused.isError, true);
    assert.match((refused.content as { text: string }[])[0].text, /invalid repository slug/);
  } finally {
    await cleanup(t);
  }
});

test("baseline + complete/stop capture: detail state carries the diff once, lists omit it", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    await publishRepoEnv(t, principal, "flow-env");
    const clonesAfterPublish = t.clones.length;
    assert.ok(clonesAfterPublish >= 2, "clone ran at setup start and publish verification");

    const mcp = new McpServer(t.daemon);
    const parse = (r: Record<string, unknown>): any => JSON.parse((r.content as { text: string }[])[0].text);
    const created = parse(
      await mcp.callTool("session.create", { environment: "flow-env", project: "alpha" }, principal),
    );
    const sid: string = created.session_id;
    await waitFor("session running", () => t.daemon.getState(sid, principal)?.status === "running");
    assert.ok(t.clones.length > clonesAfterPublish, "clone ran for the run session bootstrap");
    const record = t.daemon.store.getSessionRecord(TENANT, sid)!;
    assert.match(record.diff_base ?? "", /^[0-9a-f]{40}$/, "baseline HEAD recorded in the registry row");

    await mcp.callTool("session.write", { session_id: sid, path: "app.txt", content: "line1\nchanged by agent\n" }, principal);
    await t.daemon.flushEvents();
    await t.daemon.completeSession(sid, principal, "done");

    const atComplete = t.daemon.getState(sid, principal)!;
    assert.equal(atComplete.status, "done");
    assert.ok(atComplete.diff, "diff captured at agent-terminal complete");
    assert.equal(atComplete.diff.base, record.diff_base);
    assert.match(atComplete.diff.diff, /\+changed by agent/);
    assert.equal(atComplete.diff.truncated, false);

    await t.daemon.stopSession(sid, principal);
    const events = t.daemon.store.getEvents(TENANT, sid);
    assert.equal(events.filter((e) => e.type === "session.diff_captured").length, 1, "capture runs exactly once across complete + stop");
    const afterStop = t.daemon.getState(sid, principal)!;
    assert.equal(afterStop.status, "done", "terminal outcome survives the teardown stop");
    assert.ok(afterStop.diff?.diff.includes("changed by agent"));

    const list = parse(await mcp.callTool("session.list", {}, principal)) as any[];
    const row = list.find((s) => s.session_id === sid);
    assert.equal("diff" in row, false, "MCP session.list summary carries no diff key");
  } finally {
    await cleanup(t);
  }
});

void test("repo-bound stop: outbox deliverable stays out of the settle diff and sweeps into custody (CAC-95)", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    await publishRepoEnv(t, principal, "outbox-env");
    const created = await t.daemon.createSession({ environment: "outbox-env", project: "alpha", principal });
    const sid = created.session_id;
    await waitFor("session running", () => t.daemon.getState(sid, principal)?.status === "running");

    const agent = t.daemon.agentFor(sid, principal);
    await agent.write("app.txt", "line1\nrepo change\n");
    await agent.write("outbox/report.txt", "deliverable-planted-95\n");
    await t.daemon.flushEvents();
    await t.daemon.stopSession(sid, principal);

    const events = t.daemon.store.getEvents(TENANT, sid);
    const diffEvents = events.filter((e) => e.type === "session.diff_captured");
    assert.equal(diffEvents.length, 1, "settle diff captured once");
    const diffText = String(diffEvents[0].payload.diff);
    assert.match(diffText, /\+repo change/, "repository work is in the settle diff");
    assert.equal(diffText.includes("outbox/report.txt"), false, "outbox path stays out of the settle diff");
    assert.equal(diffText.includes("deliverable-planted-95"), false, "outbox content stays out of the settle diff");

    const artifacts = events.filter((e) => e.type === "session.artifact_captured");
    assert.equal(artifacts.length, 1, "the deliverable sweeps into transit custody instead");
    assert.equal(artifacts[0].payload.filename, "report.txt");
    assert.equal(
      Buffer.from(String(artifacts[0].payload.content_base64), "base64").toString("utf8"),
      "deliverable-planted-95\n",
    );
    const state = t.daemon.getState(sid, principal)!;
    assert.deepEqual(state.artifacts.map((a) => a.filename), ["report.txt"]);
  } finally {
    await cleanup(t);
  }
});

test("capture failure (git broken before stop) settles cleanly with no diff", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    await publishRepoEnv(t, principal, "broken-env");
    const created = await t.daemon.createSession({ environment: "broken-env", project: "alpha", principal });
    await waitFor("session running", () => t.daemon.getState(created.session_id, principal)?.status === "running");
    const agent = t.daemon.agentFor(created.session_id, principal);
    await agent.exec("rm -rf .git");
    await agent.write("app.txt", "line1\nchanged\n");
    await t.daemon.flushEvents();
    await t.daemon.stopSession(created.session_id, principal);
    const state = t.daemon.getState(created.session_id, principal)!;
    assert.equal(state.status, "stopped", "stop completed despite the broken git workdir");
    assert.equal(state.diff, null, "no diff recorded when capture fails");
    assert.equal(
      t.daemon.store.getEvents(TENANT, created.session_id).filter((e) => e.type === "session.diff_captured").length,
      0,
    );
  } finally {
    await cleanup(t);
  }
});

test("non-repo environment: no clone, no baseline, no diff, no git capture", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    const setup = await t.daemon.startSetupSession({ environment: "plain-env", principal });
    const scripted = await t.daemon.setEnvScript(setup.session_id, GIT_SCRIPT, principal);
    await t.daemon.requestEnvApproval(setup.session_id, principal);
    await t.daemon.appendEnvDecision(
      "plain-env",
      "approved",
      { script_revision: scripted.script_revision, script_sha256: scripted.script_sha256 },
      principal,
    );
    await t.daemon.publishEnvironment(setup.session_id, principal);
    await waitFor("plain publish", () => t.daemon.store.foldEnvironmentState(TENANT, "plain-env")?.status === "published");
    await t.daemon.stopSession(setup.session_id, principal);

    const created = await t.daemon.createSession({ environment: "plain-env", project: "alpha", principal });
    await waitFor("session running", () => t.daemon.getState(created.session_id, principal)?.status === "running");
    await t.daemon.agentFor(created.session_id, principal).write("app.txt", "changed\n");
    await t.daemon.flushEvents();
    await t.daemon.stopSession(created.session_id, principal);
    assert.equal(t.clones.length, 0, "clone never ran for an unbound environment");
    assert.equal(t.daemon.store.getSessionRecord(TENANT, created.session_id)!.diff_base, null);
    assert.equal(t.daemon.getState(created.session_id, principal)!.diff, null);
  } finally {
    await cleanup(t);
  }
});

test("reap captures the diff before the destroy attempt (local destroyByRef refuses, capture lands first)", { timeout: 180_000 }, async () => {
  const t = makeDaemon();
  const principal = tenantPrincipal(TENANT);
  let sid = "";
  try {
    registerInstallation(t.daemon, TENANT);
    await publishRepoEnv(t, principal, "reap-env");
    const created = await t.daemon.createSession({ environment: "reap-env", project: "alpha", principal });
    sid = created.session_id;
    await waitFor("session running", () => t.daemon.getState(sid, principal)?.status === "running");
    await t.daemon.agentFor(sid, principal).write("app.txt", "line1\nreaped change\n");
    await t.daemon.flushEvents();
    await t.daemon.shutdown();

    // Backdate the session log past the 24h zombie threshold.
    const db = new DatabaseSync(join(t.dataDir, "events.db"));
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(`UPDATE events SET ts = ? WHERE tenant_id = ? AND session_id = ?`).run(twoDaysAgo, TENANT, sid);
    db.close();

    const daemon2 = new Daemon({
      dataDir: t.dataDir,
      tenantId: "owner-tenant",
      vaultEnv: t.vaultEnv,
      // This test owns the manual reap; disable the automatic boot
      // sweep so it cannot race the manual capture/destroy attempt.
      // The sweep itself is covered by the dashboard-management tests.
      spriteReaper: { enabled: false },
    });
    daemon2.start();
    try {
      // Local destroyByRef only accepts verify paths, so the destroy
      // throws after capture: the diff event must already be durable.
      await assert.rejects(() => daemon2.reapSessionFromDashboard(sid, principal), /refusing to delete/);
      const state = daemon2.getState(sid, principal)!;
      assert.ok(state.diff?.diff.includes("reaped change"), "diff captured before the destroy attempt");
      assert.equal(
        daemon2.store.getEvents(TENANT, sid).filter((e) => e.type === "session.diff_captured").length,
        1,
      );
    } finally {
      await daemon2.shutdown().catch(() => undefined);
    }
  } finally {
    await cleanup(t);
  }
});

test("dashboard POST /api/environments: repo validation 400s are plain, success binds repo", { timeout: 120_000 }, async () => {
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const clones: CloneCall[] = [];
  const h = await makeTestHarness({
    dataDirPrefix: "cac-enc1013-dash-",
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi(calls),
      cloneFn: async ({ channel, repository, token }) => {
        clones.push({ repository, token, workdirEntries: readdirSync(channel.workdir) });
      },
    },
  });
  try {
    const post = async (headers: Record<string, string>, body: unknown) => {
      const res = await fetch(`${h.base}/api/environments`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) };
    };

    const badSlug = await post(h.asA, { environment: "dash-bad", repo: "bad slug" });
    assert.equal(badSlug.status, 400);
    assert.match(badSlug.body.error, /invalid repository slug/);
    assert.equal(badSlug.body.error.includes("—"), false, "no em dash in the user-facing error");

    const noInstall = await post(h.asA, { environment: "dash-noinstall", repo: SLUG });
    assert.equal(noInstall.status, 400);
    assert.match(noInstall.body.error, /Connect GitHub on the Account page/);
    assert.equal(noInstall.body.error.includes("—"), false);

    registerInstallation(h.daemon, "tenant-a");
    const unreachable = await post(h.asA, { environment: "dash-missing", repo: "other/nope" });
    assert.equal(unreachable.status, 400);
    assert.match(unreachable.body.error, /not accessible/);

    const created = await post(h.asA, { environment: "dash-bound", repo: SLUG });
    assert.equal(created.status, 201);
    assert.equal(created.body.repo, SLUG);
    assert.equal(clones.length, 1, "setup clone ran through the dashboard create route");

    const listRes = await fetch(`${h.base}/api/environments`, { headers: h.asA });
    const list = (await listRes.json()) as any[];
    assert.equal(list.find((e) => e.name === "dash-bound")!.repo, SLUG, "list summary carries repo");
    const detailRes = await fetch(`${h.base}/api/environments/dash-bound`, { headers: h.asA });
    assert.equal(((await detailRes.json())).repo, SLUG, "detail carries repo");
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("CAC-94: async repo-bound run session reaches running with session artifact outbox, clone saw empty workdir", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    await publishRepoEnv(t, principal, "outbox-env");
    const clonesAfterPublish = t.clones.length;

    const created = await t.daemon.createSession({ environment: "outbox-env", project: "alpha", principal });
    await waitFor("outbox-env session running", () => t.daemon.getState(created.session_id, principal)?.status === "running");
    assert.equal(
      existsSync(sessionOutboxPath(created.workdir)),
      true,
      "session artifact outbox exists on disk once the repo-bound session runs",
    );
    const runClones = t.clones.slice(clonesAfterPublish);
    assert.equal(runClones.length, 1, "run bootstrap cloned exactly once");
    assert.deepEqual(runClones[0].workdirEntries, [], "clone observed an empty workdir (no outbox created before clone)");
    await t.daemon.stopSession(created.session_id, principal);
  } finally {
    await cleanup(t);
  }
});

void test("CAC-95: inherited outbox contents are cleared at the running transition, dir remains", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    registerInstallation(t.daemon, TENANT);
    // Publish an env whose replay script leaves a stale file in
    // the outbox before the running transition ensures it.
    const staleScript = [GIT_SCRIPT.trimEnd(), "mkdir -p outbox", "printf 'stale\\n' > outbox/stale.txt", ""].join("\n");
    const setup = await t.daemon.startSetupSession({ environment: "stale-outbox-env", repo: SLUG, principal });
    const scripted = await t.daemon.setEnvScript(setup.session_id, staleScript, principal);
    await t.daemon.requestEnvApproval(setup.session_id, principal);
    await t.daemon.appendEnvDecision(
      "stale-outbox-env",
      "approved",
      { script_revision: scripted.script_revision, script_sha256: scripted.script_sha256 },
      principal,
    );
    await t.daemon.publishEnvironment(setup.session_id, principal);
    await waitFor("publish of stale-outbox-env", () =>
      t.daemon.store.foldEnvironmentState(TENANT, "stale-outbox-env")?.status === "published",
    );

    const created = await t.daemon.createSession({ environment: "stale-outbox-env", project: "alpha", principal });
    await waitFor("stale-outbox session running", () => t.daemon.getState(created.session_id, principal)?.status === "running");
    assert.equal(existsSync(sessionOutboxPath(created.workdir)), true, "the outbox dir itself remains");
    assert.equal(
      existsSync(join(created.workdir, "outbox", "stale.txt")),
      false,
      "the inherited stale file is gone before the agent acts",
    );

    await t.daemon.agentFor(created.session_id, principal).write("outbox/fresh.txt", "fresh\n");
    await t.daemon.stopSession(created.session_id, principal);
    const captured = t.daemon.store
      .getEvents(TENANT, created.session_id)
      .filter((e) => e.type === "session.artifact_captured");
    assert.deepEqual(
      captured.map((e) => String(e.payload.filename)),
      ["fresh.txt"],
      "only this session's deliverable sweeps; the stale file never rode custody",
    );
  } finally {
    await cleanup(t);
  }
});

void test("CAC-94: sync repo-bound default session reaches running with session artifact outbox", { timeout: 60_000 }, async () => {
  const t = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    // The sync path serves the default environment only, so seed its
    // registry row repo-bound directly (no published script, no clone).
    t.daemon.store.upsertEnvironment(TENANT, "default", "local", null, null, SLUG);
    const created = await t.daemon.createSession({ environment: "default", principal });
    assert.equal(created.status, "running", "sync create returns running");
    assert.equal(
      existsSync(sessionOutboxPath(created.workdir)),
      true,
      "session artifact outbox exists on disk for the sync repo-bound session (daemon ensures it unconditionally)",
    );
    await t.daemon.stopSession(created.session_id, principal);
  } finally {
    await cleanup(t);
  }
});
