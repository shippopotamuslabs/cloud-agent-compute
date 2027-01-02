// Tests for CAC-120:
//   - checkpoint.list MCP tool & GET /api/checkpoints (filtering, sorting, expiry, tenant isolation)
//   - cloneBoundRepository / checkoutBoundRepositoryBranch on a real local git repository
//   - session.create with branch (replay path, restored path, invalid/unbound rejection)
//   - session.create with explicit checkpoint_id (happy fork, expired, missing, fork failure with zero silent fallback)
//   - GET /api/environments/:name/branches (live GitHub branches, default first, error mappings, no token leak)

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ExecChannel } from "../src/channel.js";
import type { ExecResult } from "../src/types.js";
import { Daemon, type SessionCheckpointSummary } from "../src/daemon.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { McpServer } from "../src/mcp.js";
import { ownerBreakglassPrincipal } from "../src/principal.js";
import type {
  CheckpointSource,
  ComputeProvider,
  ProviderSession,
  SessionSpec,
} from "../src/providers/index.js";
import {
  RepoBindingValidationError,
  checkoutBoundRepositoryBranch,
  cloneBoundRepository,
} from "../src/repo-binding.js";
import { SESSION_CHECKPOINT_TTL_MS } from "../src/session-checkpoints.js";
import { sha256Hex } from "../src/store.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import { makeTestHarness, cleanupTestHarness } from "./helpers/dashboard-harness.js";
import { fakeGitHubApi, type RecordedGitHubCall } from "./helpers/github-fake.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";

const OWNER = "owner-cac120";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const SLUG = "shippopotamuslabs/stratum";
const SCRIPT = "#!/bin/bash\necho ready\n";
const SCRIPT_SHA = sha256Hex(SCRIPT);
const BASE_MS = Date.parse("2027-01-10T00:00:00.000Z");

function makeFakeExecChannel(workdir: string): ExecChannel {
  const run = (cmd: string): Promise<ExecResult> => {
    if (cmd.includes("git rev-parse HEAD")) {
      return Promise.resolve({ stdout: "1111111111111111111111111111111111111111\n", stderr: "", exit_code: 0 });
    }
    if (cmd.includes("git rev-parse --abbrev-ref HEAD")) {
      const marker = join(workdir, ".mock-branch");
      const branch = existsSync(marker) ? readFileSync(marker, "utf8").trim() : "main";
      return Promise.resolve({ stdout: `${branch}\n`, stderr: "", exit_code: 0 });
    }
    try {
      const stdout = execFileSync("bash", ["-c", cmd], { cwd: workdir, encoding: "utf8" });
      return Promise.resolve({ stdout, stderr: "", exit_code: 0 });
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return Promise.resolve({
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
        exit_code: e.status ?? 1,
      });
    }
  };
  return { workdir, run };
}

function makeFakeGitProvider(opts?: {
  forkError?: Error;
  name?: string;
}): {
  provider: ComputeProvider;
  createCalls: SessionSpec[];
  forkCalls: Array<{ spec: SessionSpec; source: CheckpointSource }>;
  destroyCalls: string[];
} {
  const createCalls: SessionSpec[] = [];
  const forkCalls: Array<{ spec: SessionSpec; source: CheckpointSource }> = [];
  const destroyCalls: string[] = [];
  const name = opts?.name ?? "sprites";

  const makeSession = (spec: SessionSpec, refPrefix: string): ProviderSession => {
    const wd = mkdtempSync(join(tmpdir(), "cac120-wd-"));
    return {
      provider_ref: `${refPrefix}-${spec.session_id.slice(0, 8)}`,
      channel: makeFakeExecChannel(wd),
    };
  };

  const provider: ComputeProvider = {
    name,
    available: () => true,
    unavailableReason: () => null,
    createSession: (spec) => {
      createCalls.push(spec);
      return Promise.resolve(makeSession(spec, "fresh"));
    },
    createSessionFromCheckpoint: (spec, source) => {
      forkCalls.push({ spec, source });
      if (opts?.forkError) return Promise.reject(opts.forkError);
      return Promise.resolve(makeSession(spec, "fork"));
    },
    writeBootstrapFile: (_session, file) => {
      mkdirSync(dirname(file.path), { recursive: true });
      writeFileSync(file.path, file.content, "utf8");
      return Promise.resolve(file.path);
    },
    destroySession: (session) => {
      destroyCalls.push(session.provider_ref);
      rmSync(session.channel.workdir, { recursive: true, force: true });
      return Promise.resolve();
    },
  };
  return { provider, createCalls, forkCalls, destroyCalls };
}

function seedPublishedEnv(
  daemon: Daemon,
  tenantId: string,
  envName: string,
  opts?: {
    provider?: string;
    repo?: string | null;
    checkpointRef?: string | null;
    checkpointSourceRef?: string | null;
  },
): void {
  const provider = opts?.provider ?? "sprites";
  const setupId = `setup-${envName}`;
  daemon.store.upsertEnvironment(tenantId, envName, provider, null, null, opts?.repo ?? null);
  daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: setupId,
    environment: envName,
    project: "p",
    provider,
    provider_ref: null,
    workdir: "/tmp/setup",
    kind: "setup",
  });
  const ts = (s: number) => new Date(BASE_MS + s * 1000).toISOString();
  daemon.store.appendEvent({ tenant_id: tenantId, session_id: setupId, seq: 1, type: "session.created", ts: ts(1), payload: { environment: envName, project: "p", provider, kind: "setup" } });
  daemon.store.appendEvent({ tenant_id: tenantId, session_id: setupId, seq: 2, type: "env.setup_started", ts: ts(2), payload: { environment: envName } });
  daemon.store.appendEvent({ tenant_id: tenantId, session_id: setupId, seq: 3, type: "env.script_updated", ts: ts(3), payload: { environment: envName, script: SCRIPT, script_revision: 1, script_sha256: SCRIPT_SHA } });
  daemon.store.appendEvent({ tenant_id: tenantId, session_id: setupId, seq: 4, type: "env.approval_requested", ts: ts(4), payload: { environment: envName, script_revision: 1, script_sha256: SCRIPT_SHA } });
  daemon.store.appendEvent({ tenant_id: tenantId, session_id: setupId, seq: 5, type: "env.approved", ts: ts(5), payload: { environment: envName, script_revision: 1, script_sha256: SCRIPT_SHA } });
  daemon.store.appendEvent({
    tenant_id: tenantId,
    session_id: setupId,
    seq: 6,
    type: "env.published",
    ts: ts(6),
    payload: {
      environment: envName,
      version: 1,
      provider,
      script: SCRIPT,
      script_revision: 1,
      script_sha256: SCRIPT_SHA,
      ...(opts?.checkpointRef && opts?.checkpointSourceRef
        ? {
            checkpoint_ref: opts.checkpointRef,
            checkpoint_source_ref: opts.checkpointSourceRef,
            checkpoint_sha256: SCRIPT_SHA,
            checkpoint_revision: 1,
          }
        : {}),
    },
  });
}

function parseToolJson<T>(res: Record<string, unknown>): T {
  const content = res.content as Array<{ text: string }>;
  return JSON.parse(content[0].text) as T;
}

async function waitFor(label: string, check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

void test("checkpoint.list MCP + GET /api/checkpoints filter, sort newest first, respect expiry, and isolate tenants", async () => {
  const h = await makeTestHarness({
    dataDirPrefix: "cac120-list-",
    tenantId: OWNER,
    tenantA: TENANT_A,
    tenantB: TENANT_B,
  });
  try {
    const nowMs = Date.now();
    const expiredTakenAt = nowMs - SESSION_CHECKPOINT_TTL_MS - 3_600_000;
    const olderTakenAt = nowMs - 7_200_000;
    const newerTakenAt = nowMs - 1_800_000;

    h.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-expired",
      tenant_id: TENANT_A,
      session_id: "sess-old",
      source_ref: "secret-src-old",
      title: "Expired work",
      environment: "app-env",
      env_revision: 1,
      repo: SLUG,
      branch: "feat/old",
      head_commit: "aaa",
      dirty_at_capture: true,
      taken_at: expiredTakenAt,
      last_activity_at: new Date(expiredTakenAt).toISOString(),
    });
    h.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-older",
      tenant_id: TENANT_A,
      session_id: "sess-1",
      source_ref: "secret-src-1",
      title: "Older main",
      environment: "app-env",
      env_revision: 1,
      repo: SLUG,
      branch: "main",
      head_commit: "bbb",
      dirty_at_capture: false,
      taken_at: olderTakenAt,
      last_activity_at: new Date(olderTakenAt).toISOString(),
    });
    h.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-newer",
      tenant_id: TENANT_A,
      session_id: "sess-2",
      source_ref: "secret-src-2",
      title: "Newer feature",
      environment: "app-env",
      env_revision: 1,
      repo: SLUG,
      branch: "feat/x",
      head_commit: "ccc",
      dirty_at_capture: true,
      taken_at: newerTakenAt,
      last_activity_at: new Date(newerTakenAt).toISOString(),
    });
    h.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-other-env",
      tenant_id: TENANT_A,
      session_id: "sess-3",
      source_ref: "secret-src-3",
      title: "Other env",
      environment: "other-env",
      env_revision: 1,
      repo: null,
      branch: "feat/x",
      head_commit: "ddd",
      dirty_at_capture: false,
      taken_at: newerTakenAt + 1000,
      last_activity_at: null,
    });
    h.daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-tenant-b",
      tenant_id: TENANT_B,
      session_id: "sess-b",
      source_ref: "secret-src-b",
      title: "Tenant B only",
      environment: "app-env",
      env_revision: 1,
      repo: SLUG,
      branch: "feat/x",
      head_commit: "eee",
      dirty_at_capture: false,
      taken_at: newerTakenAt + 2000,
      last_activity_at: null,
    });

    const principalA = { kind: "tenant" as const, tenantId: TENANT_A, uid: TENANT_A };
    const mcp = new McpServer(h.daemon);

    const mcpDefault = parseToolJson<SessionCheckpointSummary[]>(
      await mcp.callTool("checkpoint.list", { environment: "app-env" }, principalA),
    );
    assert.deepEqual(
      mcpDefault.map((c) => c.checkpoint_id),
      ["cac-s-newer", "cac-s-older"],
    );
    assert.equal("source_ref" in mcpDefault[0], false);
    assert.deepEqual(Object.keys(mcpDefault[0]).sort(), [
      "branch",
      "checkpoint_id",
      "dirty_at_capture",
      "environment",
      "expires_at",
      "head_commit",
      "last_activity_at",
      "repo",
      "session_id",
      "taken_at",
      "title",
    ]);

    const mcpBranch = parseToolJson<SessionCheckpointSummary[]>(
      await mcp.callTool("checkpoint.list", { environment: "app-env", branch: "feat/x" }, principalA),
    );
    assert.deepEqual(
      mcpBranch.map((c) => c.checkpoint_id),
      ["cac-s-newer"],
    );

    // branch null is accepted and selects checkpoints with no branch (none seeded here).
    const mcpNullBranch = parseToolJson<SessionCheckpointSummary[]>(
      await mcp.callTool("checkpoint.list", { environment: "app-env", branch: null }, principalA),
    );
    assert.deepEqual(mcpNullBranch.map((c) => c.checkpoint_id), []);

    // The advertised schema allows branch null, so conforming clients can send it.
    const toolsRes = (await mcp.handleJsonRpc(
      { jsonrpc: "2.0", id: 99, method: "tools/list" },
      principalA,
    )) as {
      result: {
        tools: Array<{ name: string; inputSchema: { properties: { branch?: { type: unknown } } } }>;
      };
    };
    const ckptTool = toolsRes.result.tools.find((t) => t.name === "checkpoint.list");
    assert.deepEqual(ckptTool?.inputSchema.properties.branch?.type, ["string", "null"]);

    const mcpWithExpired = parseToolJson<SessionCheckpointSummary[]>(
      await mcp.callTool(
        "checkpoint.list",
        { environment: "app-env", include_expired: true },
        principalA,
      ),
    );
    assert.deepEqual(
      mcpWithExpired.map((c) => c.checkpoint_id),
      ["cac-s-newer", "cac-s-older", "cac-s-expired"],
    );

    const httpDefault = await fetch(`${h.base}/api/checkpoints?environment=app-env`, { headers: h.asA });
    assert.equal(httpDefault.status, 200);
    const httpDefaultBody = (await httpDefault.json()) as SessionCheckpointSummary[];
    assert.deepEqual(
      httpDefaultBody.map((c) => c.checkpoint_id),
      ["cac-s-newer", "cac-s-older"],
    );

    const httpExpired = await fetch(
      `${h.base}/api/checkpoints?environment=app-env&include_expired=true`,
      { headers: h.asA },
    );
    assert.equal(httpExpired.status, 200);
    const httpExpiredBody = (await httpExpired.json()) as SessionCheckpointSummary[];
    assert.deepEqual(
      httpExpiredBody.map((c) => c.checkpoint_id),
      ["cac-s-newer", "cac-s-older", "cac-s-expired"],
    );

    const httpBadFlag = await fetch(`${h.base}/api/checkpoints?include_expired=maybe`, { headers: h.asA });
    assert.equal(httpBadFlag.status, 400);

    const httpTenantB = await fetch(`${h.base}/api/checkpoints`, { headers: h.asB });
    assert.equal(httpTenantB.status, 200);
    const httpTenantBBody = (await httpTenantB.json()) as SessionCheckpointSummary[];
    assert.deepEqual(
      httpTenantBBody.map((c) => c.checkpoint_id),
      ["cac-s-tenant-b"],
    );
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("cloneBoundRepository and checkoutBoundRepositoryBranch check out requested branch and reject invalid names", async () => {
  const root = mkdtempSync(join(tmpdir(), "cac120-git-"));
  const remoteDir = join(root, "remote.git");
  const seedDir = join(root, "seed");
  const cloneDir = join(root, "clone");
  try {
    execFileSync("git", ["init", "--bare", "-b", "main", remoteDir]);
    execFileSync("git", ["init", "-b", "main", seedDir]);
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: seedDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: seedDir });
    writeFileSync(join(seedDir, "README.md"), "main\n");
    execFileSync("git", ["add", "."], { cwd: seedDir });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: seedDir });
    execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: seedDir });
    execFileSync("git", ["push", "-q", "origin", "main"], { cwd: seedDir });

    execFileSync("git", ["checkout", "-qb", "feat/target"], { cwd: seedDir });
    writeFileSync(join(seedDir, "feature.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: seedDir });
    execFileSync("git", ["commit", "-qm", "feature"], { cwd: seedDir });
    execFileSync("git", ["push", "-q", "origin", "feat/target"], { cwd: seedDir });

    // Local channel that rewrites the GitHub URL to the local bare repo.
    const makeLocalGitChannel = (cwd: string): ExecChannel => ({
      workdir: cwd,
      run: (cmd) => {
        const rewritten = cmd.replaceAll(
          `https://x-access-token:fake-tok@github.com/${SLUG}.git`,
          remoteDir,
        );
        try {
          const out = execFileSync("bash", ["-c", rewritten], { cwd, encoding: "utf8" });
          return Promise.resolve({ stdout: out, stderr: "", exit_code: 0 });
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string };
          return Promise.resolve({
            stdout: e.stdout ?? "",
            stderr: e.stderr ?? "",
            exit_code: e.status ?? 1,
          });
        }
      },
    });

    execFileSync("mkdir", ["-p", cloneDir]);
    const ch = makeLocalGitChannel(cloneDir);
    await assert.rejects(
      () => cloneBoundRepository(ch, SLUG, "fake-tok", { branch: "bad..branch" }),
      RepoBindingValidationError,
    );
    await assert.rejects(
      () => cloneBoundRepository(ch, SLUG, "fake-tok", { branch: "-bad-flag" }),
      RepoBindingValidationError,
    );

    await cloneBoundRepository(ch, SLUG, "fake-tok", { branch: "feat/target" });
    assert.equal(
      execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: cloneDir, encoding: "utf8" }).trim(),
      "feat/target",
    );
    assert.equal(
      execFileSync("git", ["remote", "get-url", "origin"], { cwd: cloneDir, encoding: "utf8" }).trim(),
      `https://github.com/${SLUG}.git`,
    );

    await checkoutBoundRepositoryBranch(ch, SLUG, "fake-tok", "main");
    assert.equal(
      execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: cloneDir, encoding: "utf8" }).trim(),
      "main",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("session.create handles branch checkout and explicit checkpoint_id without silent fallback", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac120-daemon-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const cloneCalls: Array<{ repository: string; branch?: string }> = [];
  const fake = makeFakeGitProvider();
  const nowMs = BASE_MS + 60_000;

  const daemon = new Daemon({
    dataDir,
    tenantId: OWNER,
    spriteReaper: { now: () => nowMs },
    entitlementGate: new EntitlementGate({
      client: { check: () => Promise.resolve("entitled") } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi([]),
      cloneFn: ({ channel, repository, branch }) => {
        cloneCalls.push({ repository, branch });
        if (branch) writeFileSync(join(channel.workdir, ".mock-branch"), branch, "utf8");
        return Promise.resolve();
      },
    },
  });
  (daemon as unknown as { providers: Map<string, ComputeProvider> }).providers.set("sprites", fake.provider);
  daemon.start();

  try {
    const principal = ownerBreakglassPrincipal(OWNER);
    const mcp = new McpServer(daemon);

    seedPublishedEnv(daemon, OWNER, "repo-env", { repo: SLUG });
    seedPublishedEnv(daemon, OWNER, "repo-ckpt-env", {
      repo: SLUG,
      checkpointRef: "env-ckpt-1",
      checkpointSourceRef: "env-src-1",
    });
    seedPublishedEnv(daemon, OWNER, "no-repo-env", { repo: null });

    // 1. Fresh branch start on replay path.
    const branchRes = parseToolJson<{ session_id: string; branch?: string }>(
      await mcp.callTool("session.create", { environment: "repo-env", branch: "feat/target" }, principal),
    );
    assert.equal(branchRes.branch, "feat/target");
    await waitFor("replay branch bootstrap", () => {
      const s = daemon.getState(branchRes.session_id, principal);
      return s?.status === "running" || s?.status === "failed";
    });
    assert.equal(daemon.getState(branchRes.session_id, principal)?.status, "running");
    assert.equal(daemon.getState(branchRes.session_id, principal)?.branch, "feat/target");
    assert.deepEqual(cloneCalls[0], { repository: SLUG, branch: "feat/target" });

    // 2. Fresh start without branch does not pass a branch into clone.
    const plainRes = parseToolJson<{ session_id: string; branch?: string }>(
      await mcp.callTool("session.create", { environment: "repo-env" }, principal),
    );
    assert.equal(plainRes.branch, undefined);
    await waitFor("plain bootstrap", () => daemon.getState(plainRes.session_id, principal)?.status === "running");
    assert.equal(cloneCalls[1].branch, undefined);

    // 3. Branch start on env-template-restored environment checks out branch.
    const restoredBranchRes = parseToolJson<{ session_id: string; branch?: string }>(
      await mcp.callTool("session.create", { environment: "repo-ckpt-env", branch: "feat/restored" }, principal),
    );
    await waitFor("restored branch bootstrap", () => {
      const s = daemon.getState(restoredBranchRes.session_id, principal);
      return s?.status === "running" || s?.status === "failed";
    });
    assert.equal(daemon.getState(restoredBranchRes.session_id, principal)?.status, "running");
    assert.equal(daemon.getState(restoredBranchRes.session_id, principal)?.branch, "feat/restored");
    assert.deepEqual(cloneCalls[2], { repository: SLUG, branch: "feat/restored" });

    // 4. Invalid branch name & unbound env fail before VM spend.
    const createCountBeforeInvalid = fake.createCalls.length;
    const badBranch = await mcp.callTool(
      "session.create",
      { environment: "repo-env", branch: "bad..branch" },
      principal,
    );
    assert.equal(badBranch.isError, true);
    assert.equal(parseToolJson<{ code: string }>(badBranch).code, "invalid_branch");

    const unboundBranch = await mcp.callTool(
      "session.create",
      { environment: "no-repo-env", branch: "main" },
      principal,
    );
    assert.equal(unboundBranch.isError, true);
    assert.equal(parseToolJson<{ code: string }>(unboundBranch).code, "invalid_branch");
    assert.equal(fake.createCalls.length, createCountBeforeInvalid);

    // 5. Explicit expired checkpoint returns checkpoint_expired with expiry date & zero VM spend.
    const expiredRec = daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-exp",
      tenant_id: OWNER,
      session_id: "old-s",
      source_ref: "parked-src-exp",
      title: "Expired",
      environment: "repo-env",
      env_revision: 1,
      repo: SLUG,
      branch: "feat/old",
      head_commit: "1111111111111111111111111111111111111111",
      dirty_at_capture: false,
      taken_at: nowMs - SESSION_CHECKPOINT_TTL_MS - 10_000,
      last_activity_at: null,
    });
    const forksBeforeExpired = fake.forkCalls.length;
    const createsBeforeExpired = fake.createCalls.length;
    const expCall = await mcp.callTool("session.create", { checkpoint_id: "cac-s-exp" }, principal);
    assert.equal(expCall.isError, true);
    const expBody = parseToolJson<{ code: string; expires_at?: string }>(expCall);
    assert.equal(expBody.code, "checkpoint_expired");
    assert.equal(expBody.expires_at, expiredRec.expires_at);
    assert.equal(fake.forkCalls.length, forksBeforeExpired);
    assert.equal(fake.createCalls.length, createsBeforeExpired);

    // 6. Missing checkpoint returns checkpoint_restore_failed with zero VM spend.
    const missCall = await mcp.callTool("session.create", { checkpoint_id: "cac-s-missing" }, principal);
    assert.equal(missCall.isError, true);
    assert.equal(parseToolJson<{ code: string }>(missCall).code, "checkpoint_restore_failed");
    assert.equal(fake.createCalls.length, createsBeforeExpired);

    // 7. Explicit valid checkpoint forks directly (no createSession, no clone) and preserves branch.
    const prevForkBranch = fake.provider.createSessionFromCheckpoint!.bind(fake.provider);
    fake.provider.createSessionFromCheckpoint = async (spec, source) => {
      const session = await prevForkBranch(spec, source);
      if (source.checkpoint_id === "cac-s-live") {
        writeFileSync(join(session.channel.workdir, ".mock-branch"), "feat/resumed", "utf8");
      }
      return session;
    };
    daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-live",
      tenant_id: OWNER,
      session_id: "prev-s",
      source_ref: "parked-src-live",
      title: "Resume me",
      environment: "repo-env",
      env_revision: 1,
      repo: SLUG,
      branch: "feat/resumed",
      head_commit: "1111111111111111111111111111111111111111",
      dirty_at_capture: true,
      taken_at: nowMs - 60_000,
      last_activity_at: new Date(nowMs - 60_000).toISOString(),
    });
    const clonesBeforeResume = cloneCalls.length;
    const createsBeforeResume = fake.createCalls.length;
    const resumed = parseToolJson<{ session_id: string; checkpoint_id?: string }>(
      await mcp.callTool("session.create", { checkpoint_id: "cac-s-live" }, principal),
    );
    assert.equal(resumed.checkpoint_id, "cac-s-live");
    await waitFor("resumed bootstrap", () => daemon.getState(resumed.session_id, principal)?.status === "running");
    assert.equal(daemon.getState(resumed.session_id, principal)?.branch, "feat/resumed");
    assert.equal(fake.createCalls.length, createsBeforeResume);
    assert.equal(cloneCalls.length, clonesBeforeResume);

    // 8. checkpoint_id with a branch fails invalid_branch before any fork or create.
    const forksBeforeBoth = fake.forkCalls.length;
    const createsBeforeBoth = fake.createCalls.length;
    const bothCall = await mcp.callTool(
      "session.create",
      { checkpoint_id: "cac-s-live", branch: "feat/x" },
      principal,
    );
    assert.equal(bothCall.isError, true);
    assert.equal(parseToolJson<{ code: string }>(bothCall).code, "invalid_branch");
    assert.equal(fake.forkCalls.length, forksBeforeBoth);
    assert.equal(fake.createCalls.length, createsBeforeBoth);
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("explicit checkpoint fork failure returns checkpoint_restore_failed with zero fallback; fresh start still falls back", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac120-nofallback-"));
  const fake = makeFakeGitProvider({ forkError: new Error("sprite fork boom") });
  const nowMs = BASE_MS + 60_000;

  const daemon = new Daemon({
    dataDir,
    tenantId: OWNER,
    spriteReaper: { now: () => nowMs },
    entitlementGate: new EntitlementGate({
      client: { check: () => Promise.resolve("entitled") } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
  });
  (daemon as unknown as { providers: Map<string, ComputeProvider> }).providers.set("sprites", fake.provider);
  daemon.start();

  try {
    const principal = ownerBreakglassPrincipal(OWNER);
    const mcp = new McpServer(daemon);
    seedPublishedEnv(daemon, OWNER, "ckpt-env", {
      checkpointRef: "env-ckpt-1",
      checkpointSourceRef: "env-src-1",
    });
    daemon.store.sessionCheckpoints.insert({
      checkpoint_id: "cac-s-fail",
      tenant_id: OWNER,
      session_id: "prev-fail",
      source_ref: "parked-src-fail",
      title: "Broken fork",
      environment: "ckpt-env",
      env_revision: 1,
      repo: null,
      branch: "feat/lost",
      head_commit: null,
      dirty_at_capture: false,
      taken_at: nowMs - 60_000,
      last_activity_at: null,
    });

    // Explicit checkpoint_id: fails loudly, NEVER calls createSession.
    const failed = await mcp.callTool("session.create", { checkpoint_id: "cac-s-fail" }, principal);
    assert.equal(failed.isError, true);
    const failedBody = parseToolJson<{ code: string; error: string }>(failed);
    assert.equal(failedBody.code, "checkpoint_restore_failed");
    assert.match(failedBody.error, /sprite fork boom/);
    assert.equal(fake.forkCalls.length, 1);
    assert.equal(fake.createCalls.length, 0);

    // Control: normal fresh start without checkpoint_id keeps ENC-1118 fallback.
    const fresh = parseToolJson<{ session_id: string }>(
      await mcp.callTool("session.create", { environment: "ckpt-env" }, principal),
    );
    assert.equal(fake.createCalls.length, 1);
    const state = daemon.getState(fresh.session_id, principal);
    assert.equal(state?.restore_fallback?.checkpoint_ref, "env-ckpt-1");
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("GET /api/environments/:name/branches returns live branches sorted with default first and maps errors", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const calls: RecordedGitHubCall[] = [];
  const baseFetch = fakeGitHubApi(calls);
  let branchStatus = 200;

  const customFetch: typeof fetch = async (url, init) => {
    const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    if (u.endsWith(`/repos/${SLUG}`)) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers.authorization === "Bearer fake-broad-token") {
        return baseFetch(url, init);
      }
      return new Response(JSON.stringify({ id: 4242, default_branch: "main" }), { status: 200 });
    }
    if (u.includes(`/repos/${SLUG}/branches`)) {
      if (branchStatus !== 200) {
        return new Response(JSON.stringify({ message: "boom secret fake-minted-token" }), { status: branchStatus });
      }
      return new Response(
        JSON.stringify([
          { name: "zeta", commit: { sha: "333" }, protected: false },
          { name: "alpha", commit: { sha: "222" }, protected: false },
          { name: "main", commit: { sha: "111" }, protected: true },
        ]),
        { status: 200 },
      );
    }
    return baseFetch(url, init);
  };

  const h = await makeTestHarness({
    dataDirPrefix: "cac120-branches-",
    tenantId: OWNER,
    tenantA: TENANT_A,
    tenantB: TENANT_B,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: customFetch,
    },
  });
  try {
    h.daemon.store.registerGitHubInstallation(TENANT_A, {
      installationId: "555",
      accountLogin: "tenant-a-org",
      accountId: "777",
      createdAt: new Date().toISOString(),
    });
    seedPublishedEnv(h.daemon, TENANT_A, "repo-env", { repo: SLUG });
    seedPublishedEnv(h.daemon, TENANT_A, "plain-env", { repo: null });
    seedPublishedEnv(h.daemon, TENANT_B, "b-repo-env", { repo: SLUG });

    const ok = await fetch(`${h.base}/api/environments/repo-env/branches`, { headers: h.asA });
    assert.equal(ok.status, 200);
    const okText = await ok.text();
    assert.equal(okText.includes("fake-minted-token"), false);
    assert.deepEqual(JSON.parse(okText), {
      environment: "repo-env",
      repo: SLUG,
      default_branch: "main",
      branches: [
        { name: "main", sha: "111", protected: true },
        { name: "alpha", sha: "222", protected: false },
        { name: "zeta", sha: "333", protected: false },
      ],
    });

    const missing = await fetch(`${h.base}/api/environments/does-not-exist/branches`, { headers: h.asA });
    assert.equal(missing.status, 404);

    const otherTenant = await fetch(`${h.base}/api/environments/repo-env/branches`, { headers: h.asB });
    assert.equal(otherTenant.status, 404);

    const unbound = await fetch(`${h.base}/api/environments/plain-env/branches`, { headers: h.asA });
    assert.equal(unbound.status, 409);

    const noInstall = await fetch(`${h.base}/api/environments/b-repo-env/branches`, { headers: h.asB });
    assert.equal(noInstall.status, 409);

    branchStatus = 502;
    const ghFail = await fetch(`${h.base}/api/environments/repo-env/branches`, { headers: h.asA });
    assert.equal(ghFail.status, 500);
    const ghFailText = await ghFail.text();
    assert.equal(ghFailText.includes("fake-minted-token"), false);
  } finally {
    await cleanupTestHarness(h);
  }
});
