// Unit tests for session checkpoint capture, git metadata probe,
// read-back verification, indexed queries, and 30-day expiry (CAC-116).

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExecChannel } from "../src/channel.js";
import {
  captureSessionCheckpoint,
  computeCheckpointExpiresAt,
  isCheckpointExpired,
  probeSessionGitMetadata,
  SESSION_CHECKPOINT_TTL_MS,
  SessionCheckpointError,
  SessionCheckpointStore,
} from "../src/session-checkpoints.js";
import type { CheckpointCapableProvider } from "../src/session-checkpoints.js";
import { EventStore } from "../src/store.js";

const TENANT_A = "tenant-ckpt-a";
const TENANT_B = "tenant-ckpt-b";
const BASE_TIME = "2027-01-02T12:00:00.000Z";
const BASE_MS = Date.parse(BASE_TIME);

function makeTempDir(prefix = "cac-ckpt-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initGitRepo(dir: string, branch = "feat/checkpoints"): string {
  runGit(dir, "init", "-b", branch);
  runGit(dir, "config", "user.email", "test@example.com");
  runGit(dir, "config", "user.name", "Test User");
  writeFileSync(join(dir, "README.md"), "hello\n", "utf8");
  runGit(dir, "add", "README.md");
  runGit(dir, "commit", "-m", "initial commit");
  return runGit(dir, "rev-parse", "HEAD");
}

function makeExecChannel(cwd: string): ExecChannel {
  return {
    workdir: cwd,
    run(command, opts) {
      return new Promise((resolve) => {
        execFile(
          "bash",
          ["-c", command],
          { cwd, timeout: opts?.timeout_ms, signal: opts?.signal },
          (err, stdout, stderr) => {
            if (!err) {
              resolve({ stdout, stderr, exit_code: 0 });
              return;
            }
            const code =
              "code" in err && typeof err.code === "number" ? err.code : 1;
            resolve({ stdout, stderr, exit_code: code });
          },
        );
      });
    },
  };
}

interface FakeCheckpointProviderOpts {
  createResult?: (sourceRef: string, comment?: string) => Promise<{ checkpoint_id: string }>;
  listResult?: (sourceRef: string) => Promise<string[]>;
  deleteThrows?: boolean;
}

function makeFakeProvider(opts: FakeCheckpointProviderOpts = {}): {
  provider: CheckpointCapableProvider;
  created: { sourceRef: string; comment?: string; id: string }[];
  deleted: { sourceRef: string; checkpointId: string }[];
  listCalls: string[];
  checkpoints: Map<string, string[]>;
} {
  const checkpoints = new Map<string, string[]>();
  const created: { sourceRef: string; comment?: string; id: string }[] = [];
  const deleted: { sourceRef: string; checkpointId: string }[] = [];
  const listCalls: string[] = [];
  let seq = 0;

  const provider: CheckpointCapableProvider = {
    name: "fake-sprites",
    async createCheckpoint(sourceRef, cpOpts) {
      if (opts.createResult) {
        return opts.createResult(sourceRef, cpOpts.comment);
      }
      seq += 1;
      const id = cpOpts.id ?? `ckpt-${seq}`;
      const existing = checkpoints.get(sourceRef) ?? [];
      existing.push(id);
      checkpoints.set(sourceRef, existing);
      created.push({ sourceRef, comment: cpOpts.comment, id });
      return { checkpoint_id: id };
    },
    async listCheckpoints(sourceRef) {
      listCalls.push(sourceRef);
      if (opts.listResult) {
        return opts.listResult(sourceRef);
      }
      return [...(checkpoints.get(sourceRef) ?? [])];
    },
    deleteCheckpoint(sourceRef, checkpointId) {
      deleted.push({ sourceRef, checkpointId });
      if (opts.deleteThrows) return Promise.reject(new Error("delete unavailable"));
      const existing = checkpoints.get(sourceRef) ?? [];
      checkpoints.set(sourceRef, existing.filter((id) => id !== checkpointId));
      return Promise.resolve();
    },
  };

  return { provider, created, deleted, listCalls, checkpoints };
}

void test("30-day expiry calculation and boundary checks", () => {
  assert.equal(SESSION_CHECKPOINT_TTL_MS, 30 * 86_400_000);
  const { taken_at, expires_at } = computeCheckpointExpiresAt(BASE_TIME);
  assert.equal(taken_at, BASE_TIME);
  assert.equal(Date.parse(expires_at) - Date.parse(taken_at), 30 * 86_400_000);

  assert.equal(isCheckpointExpired({ expires_at }, BASE_MS + SESSION_CHECKPOINT_TTL_MS - 1), false);
  assert.equal(isCheckpointExpired({ expires_at }, BASE_MS + SESSION_CHECKPOINT_TTL_MS), true);
  assert.equal(isCheckpointExpired({ expires_at }, BASE_MS + SESSION_CHECKPOINT_TTL_MS + 1), true);

  assert.throws(() => computeCheckpointExpiresAt("not-a-date"), /valid timestamp/);
});

void test("captureSessionCheckpoint: happy path verifies read-back and persists full metadata", async () => {
  const dir = makeTempDir();
  const eventStore = new EventStore(":memory:");
  try {
    const headSha = initGitRepo(dir, "feat/checkpoints");
    const fake = makeFakeProvider();
    const record = await captureSessionCheckpoint({
      store: eventStore.sessionCheckpoints,
      provider: fake.provider,
      channel: makeExecChannel(dir),
      tenant_id: TENANT_A,
      session_id: "sess-1",
      source_ref: "sprite-1",
      title: "Add checkpoints",
      environment: "env-a",
      env_revision: 3,
      repo: "shippopotamuslabs/cloud-agent-compute",
      last_activity_at: "2027-01-02T11:30:00.000Z",
      now: () => BASE_TIME,
    });

    assert.equal(fake.created.length, 1);
    assert.deepEqual(fake.listCalls, ["sprite-1"]);
    assert.match(record.checkpoint_id, /^cac-s-[0-9a-f-]{36}$/);
    assert.equal(record.checkpoint_id, fake.created[0]?.id);
    assert.equal(record.tenant_id, TENANT_A);
    assert.equal(record.session_id, "sess-1");
    assert.equal(record.source_ref, "sprite-1");
    assert.equal(record.title, "Add checkpoints");
    assert.equal(record.environment, "env-a");
    assert.equal(record.env_revision, 3);
    assert.equal(record.repo, "shippopotamuslabs/cloud-agent-compute");
    assert.equal(record.branch, "feat/checkpoints");
    assert.equal(record.head_commit, headSha);
    assert.equal(record.dirty_at_capture, false);
    assert.equal(record.taken_at, BASE_TIME);
    assert.equal(record.last_activity_at, "2027-01-02T11:30:00.000Z");
    assert.equal(
      Date.parse(record.expires_at) - Date.parse(record.taken_at),
      SESSION_CHECKPOINT_TTL_MS,
    );

    const fetched = eventStore.sessionCheckpoints.get(TENANT_A, record.checkpoint_id);
    assert.deepEqual(fetched, record);

    // Explicit id override is honored when provided.
    const explicit = await captureSessionCheckpoint({
      store: eventStore.sessionCheckpoints,
      provider: fake.provider,
      channel: makeExecChannel(dir),
      tenant_id: TENANT_A,
      session_id: "sess-1",
      source_ref: "sprite-1",
      title: "Explicit id",
      environment: "env-a",
      env_revision: 3,
      repo: null,
      last_activity_at: BASE_TIME,
      id: "custom-ckpt-42",
      now: () => BASE_TIME,
    });
    assert.equal(explicit.checkpoint_id, "custom-ckpt-42");
  } finally {
    eventStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("captureSessionCheckpoint: refuses to persist when verification fails or capture fails", async () => {
  const db = new DatabaseSync(":memory:");
  const store = new SessionCheckpointStore(db);
  try {
    // 1. Read-back missing the created checkpoint id.
    const missing = makeFakeProvider({
      listResult: () => Promise.resolve(["ckpt-other"]),
    });
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: missing.provider,
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
          now: () => BASE_TIME,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "verification_failed",
    );
    assert.deepEqual(store.list({ tenantId: TENANT_A, includeExpired: true }), []);

    // 2. Read-back throws.
    const listThrows = makeFakeProvider({
      listResult: () => Promise.reject(new Error("provider list timeout")),
    });
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: listThrows.provider,
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
          now: () => BASE_TIME,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "verification_failed",
    );
    assert.deepEqual(store.list({ tenantId: TENANT_A, includeExpired: true }), []);

    // 3. Capture throws; listCheckpoints must not be called.
    const captureThrows = makeFakeProvider({
      createResult: () => Promise.reject(new Error("disk full")),
    });
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: captureThrows.provider,
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
          now: () => BASE_TIME,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "capture_failed",
    );
    assert.deepEqual(captureThrows.listCalls, []);
    assert.deepEqual(store.list({ tenantId: TENANT_A, includeExpired: true }), []);

    // 4. Empty checkpoint id from provider.
    const emptyId = makeFakeProvider({
      createResult: () => Promise.resolve({ checkpoint_id: "   " }),
    });
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: emptyId.provider,
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
          now: () => BASE_TIME,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "capture_failed",
    );
    assert.deepEqual(emptyId.listCalls, []);

    // 5. Secret-shaped provider error details are redacted on both paths.
    const fakeSecret = "ghp_123456789012345678901234567890123456";
    const leakyCapture = makeFakeProvider({
      createResult: () => Promise.reject(new Error(`HTTP 500 with ${fakeSecret}`)),
    });
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: leakyCapture.provider,
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError &&
        err.code === "capture_failed" &&
        !err.message.includes(fakeSecret),
    );
    const leakyList = makeFakeProvider({
      listResult: () => Promise.reject(new Error("Authorization: Bearer secret-tok-value")),
    });
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: leakyList.provider,
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError &&
        err.code === "verification_failed" &&
        !err.message.includes("secret-tok-value"),
    );

    // 6. Unsupported provider (missing listCheckpoints or createCheckpoint).
    await assert.rejects(
      () =>
        captureSessionCheckpoint({
          store,
          provider: {
            name: "local",
            createCheckpoint: () => Promise.resolve({ checkpoint_id: "ckpt-x" }),
          },
          tenant_id: TENANT_A,
          session_id: "sess-1",
          source_ref: "sprite-1",
          title: null,
          environment: "env-a",
          env_revision: 1,
          repo: null,
          last_activity_at: null,
        }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "provider_unsupported",
    );
    assert.deepEqual(store.list({ tenantId: TENANT_A, includeExpired: true }), []);
  } finally {
    db.close();
  }
});

void test("captureSessionCheckpoint: verification failure deletes the orphaned provider checkpoint", async () => {
  const db = new DatabaseSync(":memory:");
  const store = new SessionCheckpointStore(db);
  const captureArgs = {
    store,
    tenant_id: TENANT_A,
    session_id: "sess-1",
    source_ref: "sprite-1",
    title: null,
    environment: "env-a",
    env_revision: 1,
    repo: null,
    last_activity_at: null,
    now: () => BASE_TIME,
  };
  try {
    // Read-back missing the created id: the provider checkpoint is deleted.
    const missing = makeFakeProvider({ listResult: () => Promise.resolve(["ckpt-other"]) });
    await assert.rejects(
      () => captureSessionCheckpoint({ ...captureArgs, provider: missing.provider }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "verification_failed",
    );
    assert.equal(missing.created.length, 1);
    assert.deepEqual(missing.deleted, [
      { sourceRef: "sprite-1", checkpointId: missing.created[0].id },
    ]);
    assert.deepEqual(store.list({ tenantId: TENANT_A, includeExpired: true }), []);

    // Read-back throws: same cleanup, original error kept.
    const listThrows = makeFakeProvider({
      listResult: () => Promise.reject(new Error("provider list timeout")),
    });
    await assert.rejects(
      () => captureSessionCheckpoint({ ...captureArgs, provider: listThrows.provider }),
      (err: unknown) =>
        err instanceof SessionCheckpointError &&
        err.code === "verification_failed" &&
        err.message.includes("provider list timeout"),
    );
    assert.deepEqual(listThrows.deleted, [
      { sourceRef: "sprite-1", checkpointId: listThrows.created[0].id },
    ]);

    // Cleanup failure is swallowed; the original wrapped error still surfaces.
    const deleteFails = makeFakeProvider({
      listResult: () => Promise.resolve(["ckpt-other"]),
      deleteThrows: true,
    });
    await assert.rejects(
      () => captureSessionCheckpoint({ ...captureArgs, provider: deleteFails.provider }),
      (err: unknown) =>
        err instanceof SessionCheckpointError && err.code === "verification_failed",
    );
    assert.equal(deleteFails.deleted.length, 1);
    assert.deepEqual(store.list({ tenantId: TENANT_A, includeExpired: true }), []);
  } finally {
    db.close();
  }
});

void test("SessionCheckpointStore.forSession returns the newest unexpired record only", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SessionCheckpointStore(db);
  try {
    const base = {
      tenant_id: TENANT_A,
      session_id: "sess-1",
      source_ref: "sprite-1",
      title: null,
      environment: "env-a",
      env_revision: 1,
      repo: null,
      branch: "main",
      head_commit: null,
      dirty_at_capture: false,
      last_activity_at: null,
    };
    store.insert({ ...base, checkpoint_id: "ckpt-expired", taken_at: BASE_MS - 31 * 86_400_000 });
    const fresh = store.insert({ ...base, checkpoint_id: "ckpt-fresh", taken_at: BASE_MS - 60_000 });
    store.insert({ ...base, session_id: "sess-2", checkpoint_id: "ckpt-other", taken_at: BASE_MS });

    assert.equal(store.forSession(TENANT_A, "sess-1", BASE_MS)?.checkpoint_id, "ckpt-fresh");
    assert.equal(store.forSession(TENANT_A, "sess-1", BASE_MS)?.expires_at, fresh.expires_at);
    assert.equal(store.forSession(TENANT_A, "sess-1", Date.parse(fresh.expires_at)), null);
    assert.equal(store.forSession(TENANT_B, "sess-1", BASE_MS), null);
  } finally {
    db.close();
  }
});

void test("probeSessionGitMetadata: clean, dirty, outbox-only, detached HEAD, non-git, and unborn HEAD", async () => {
  const dir = makeTempDir();
  const nonGitDir = makeTempDir("cac-ckpt-nongit-");
  const unbornDir = makeTempDir("cac-ckpt-unborn-");
  const db = new DatabaseSync(":memory:");
  const store = new SessionCheckpointStore(db);
  try {
    const channel = makeExecChannel(dir);
    const headSha = initGitRepo(dir, "main");

    // Clean repo.
    assert.deepEqual(await probeSessionGitMetadata(channel), {
      branch: "main",
      head_commit: headSha,
      dirty_at_capture: false,
    });

    // Outbox files alone do not mark an otherwise clean repo dirty.
    mkdirSync(join(dir, "outbox"), { recursive: true });
    writeFileSync(join(dir, "outbox", "report.html"), "<p>ok</p>\n", "utf8");
    assert.deepEqual(await probeSessionGitMetadata(channel), {
      branch: "main",
      head_commit: headSha,
      dirty_at_capture: false,
    });

    // Dirty repo (tracked modification + untracked file) still captures checkpoint.
    writeFileSync(join(dir, "README.md"), "modified\n", "utf8");
    writeFileSync(join(dir, "notes.txt"), "untracked\n", "utf8");
    const dirtyMeta = await probeSessionGitMetadata(channel);
    assert.deepEqual(dirtyMeta, {
      branch: "main",
      head_commit: headSha,
      dirty_at_capture: true,
    });

    const fake = makeFakeProvider();
    const dirtyRecord = await captureSessionCheckpoint({
      store,
      provider: fake.provider,
      channel,
      tenant_id: TENANT_A,
      session_id: "sess-dirty",
      source_ref: "sprite-dirty",
      title: "Dirty snapshot",
      environment: "env-a",
      env_revision: 1,
      repo: null,
      last_activity_at: BASE_TIME,
      now: () => BASE_TIME,
    });
    assert.equal(dirtyRecord.dirty_at_capture, true);
    assert.equal(dirtyRecord.branch, "main");
    assert.equal(dirtyRecord.head_commit, headSha);

    // Detached HEAD (dirty then clean).
    runGit(dir, "checkout", "--detach", headSha);
    assert.deepEqual(await probeSessionGitMetadata(channel), {
      branch: null,
      head_commit: headSha,
      dirty_at_capture: true,
    });
    runGit(dir, "checkout", "--", "README.md");
    rmSync(join(dir, "notes.txt"));
    assert.deepEqual(await probeSessionGitMetadata(channel), {
      branch: null,
      head_commit: headSha,
      dirty_at_capture: false,
    });

    // Non-git directory.
    assert.deepEqual(await probeSessionGitMetadata(makeExecChannel(nonGitDir)), {
      branch: null,
      head_commit: null,
      dirty_at_capture: false,
    });

    // Unborn HEAD (empty git repo with no commits yet).
    runGit(unbornDir, "init", "-b", "starter");
    assert.deepEqual(await probeSessionGitMetadata(makeExecChannel(unbornDir)), {
      branch: "starter",
      head_commit: null,
      dirty_at_capture: false,
    });
    writeFileSync(join(unbornDir, "draft.txt"), "wip\n", "utf8");
    assert.deepEqual(await probeSessionGitMetadata(makeExecChannel(unbornDir)), {
      branch: "starter",
      head_commit: null,
      dirty_at_capture: true,
    });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(unbornDir, { recursive: true, force: true });
  }
});

void test("SessionCheckpointStore: indexed queries sort newest first, filter/group by branch, isolate tenants, and handle expiry", () => {
  const db = new DatabaseSync(":memory:");
  const store = new SessionCheckpointStore(db);
  try {
    const t0 = new Date(BASE_MS - 31 * 86_400_000).toISOString(); // expired at BASE_MS
    const t1 = new Date(BASE_MS - 10 * 86_400_000).toISOString();
    const t2 = new Date(BASE_MS - 5 * 86_400_000).toISOString();
    const t3 = new Date(BASE_MS - 1 * 86_400_000).toISOString();

    const insert = (
      tenant_id: string,
      checkpoint_id: string,
      environment: string,
      branch: string | null,
      taken_at: string,
    ) =>
      store.insert({
        checkpoint_id,
        tenant_id,
        session_id: `sess-${checkpoint_id}`,
        source_ref: `sprite-${checkpoint_id}`,
        title: `title ${checkpoint_id}`,
        environment,
        env_revision: 1,
        repo: "org/repo",
        branch,
        head_commit: null,
        dirty_at_capture: false,
        taken_at,
        last_activity_at: taken_at,
      });

    insert(TENANT_A, "a-expired", "env-a", "main", t0);
    insert(TENANT_A, "a-main-old", "env-a", "main", t1);
    insert(TENANT_A, "a-feat", "env-a", "feat/ui", t2);
    insert(TENANT_A, "a-detached", "env-a", null, t3);
    insert(TENANT_A, "a-other-env", "env-b", "main", t3);
    insert(TENANT_B, "b-main", "env-a", "main", t3);

    // Default excludes expired, isolates tenant & environment, sorts newest first.
    const active = store.list({ tenantId: TENANT_A, environment: "env-a", now: BASE_MS });
    assert.deepEqual(
      active.map((r) => r.checkpoint_id),
      ["a-detached", "a-feat", "a-main-old"],
    );

    // includeExpired: true returns expired row in newest-first order.
    const withExpired = store.list({
      tenantId: TENANT_A,
      environment: "env-a",
      includeExpired: true,
      now: BASE_MS,
    });
    assert.deepEqual(
      withExpired.map((r) => r.checkpoint_id),
      ["a-detached", "a-feat", "a-main-old", "a-expired"],
    );

    // Branch filter: named branch and explicit null (detached/non-git).
    assert.deepEqual(
      store
        .list({ tenantId: TENANT_A, environment: "env-a", branch: "main", includeExpired: true })
        .map((r) => r.checkpoint_id),
      ["a-main-old", "a-expired"],
    );
    assert.deepEqual(
      store
        .list({ tenantId: TENANT_A, environment: "env-a", branch: null, now: BASE_MS })
        .map((r) => r.checkpoint_id),
      ["a-detached"],
    );

    // Grouping by branch preserves newest-first order within and across groups.
    const grouped = store.listGroupedByBranch({
      tenantId: TENANT_A,
      environment: "env-a",
      includeExpired: true,
    });
    assert.deepEqual(
      grouped.map((g) => ({
        branch: g.branch,
        ids: g.checkpoints.map((r) => r.checkpoint_id),
      })),
      [
        { branch: null, ids: ["a-detached"] },
        { branch: "feat/ui", ids: ["a-feat"] },
        { branch: "main", ids: ["a-main-old", "a-expired"] },
      ],
    );

    // Verify query plans use our indexes.
    const envPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT checkpoint_id FROM session_checkpoints
         WHERE tenant_id = ? AND environment = ?
         ORDER BY taken_at DESC`,
      )
      .all(TENANT_A, "env-a") as unknown as { detail: string }[];
    assert.ok(
      envPlan.some((row) => row.detail.includes("idx_session_checkpoints_tenant_env_taken")),
      `expected env index in query plan, got: ${JSON.stringify(envPlan)}`,
    );

    const branchPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT checkpoint_id FROM session_checkpoints
         WHERE tenant_id = ? AND environment = ? AND branch = ?
         ORDER BY taken_at DESC`,
      )
      .all(TENANT_A, "env-a", "main") as unknown as { detail: string }[];
    assert.ok(
      branchPlan.some((row) => row.detail.includes("idx_session_checkpoints_tenant_env_branch_taken")),
      `expected branch index in query plan, got: ${JSON.stringify(branchPlan)}`,
    );

    // listExpired and delete.
    assert.deepEqual(
      store.listExpired(BASE_MS).map((r) => r.checkpoint_id),
      ["a-expired"],
    );
    assert.equal(store.delete(TENANT_B, "a-expired"), false);
    assert.equal(store.delete(TENANT_A, "a-expired"), true);
    assert.equal(store.delete(TENANT_A, "a-expired"), false);
    assert.deepEqual(store.listExpired(BASE_MS), []);
  } finally {
    db.close();
  }
});
