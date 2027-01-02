// Tenant re-key tests (ENC-802): seed a temp events.db + broker.db with a
// source tenant and an untouched bystander tenant, then prove the dry run
// moves no rows, the real run moves every table (and the workspace tree)
// with folds under the new tenant matching the old tenant byte for byte,
// and the refusals fire on identical names, target collisions, and an
// empty source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LocalBroker } from "../src/broker.js";
import { EventStore } from "../src/store.js";
import { rekeyTenant, RekeyError } from "../src/tenant-rekey.js";
import type { SessionEvent } from "../src/types.js";

const FROM = "sean";
const TO = "owner-uid-fake";
const OTHER = "other-tenant";
const RUN_SID = "sess-sean-1";
const SETUP_SID = "sess-sean-setup";
const OTHER_SID = "sess-other-1";
const BOOTSTRAP_HASH = "fake-bootstrap-hash";
const CREDENTIAL_HASH = "fake-credential-hash";
const TS = "2026-12-06T00:00:00.000Z";

function ev(tenant: string, session: string, seq: number, type: SessionEvent["type"], payload: Record<string, unknown>): SessionEvent {
  return { tenant_id: tenant, session_id: session, seq, type, ts: TS, payload };
}

interface SeedResult {
  dataDir: string;
  eventsDbPath: string;
  brokerDbPath: string;
  workspacesDir: string;
  pre: {
    sessions: string[];
    envStates: unknown;
    runEvents: SessionEvent[];
    runState: unknown;
    wakes: unknown;
    otherSessions: string[];
    otherEvents: SessionEvent[];
  };
  expectedEvents: Record<string, number>;
  expectedBroker: Record<string, number>;
}

function normalizeTenantIds(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (key, v) => (key === "tenant_id" || key === "owner_tenant_id" ? "TENANT" : v)),
  );
}

/** Seed both databases, capture pre-move folds under FROM, then close. */
async function seed(opts: { targetSession?: boolean } = {}): Promise<SeedResult> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-rekey-"));
  const eventsDbPath = join(dataDir, "events.db");
  const brokerDbPath = join(dataDir, "broker.db");
  const workspacesDir = join(dataDir, "workspaces");

  const seatWorkdir = join(workspacesDir, "tenants", FROM, "sessions", RUN_SID, "workspace");
  mkdirSync(seatWorkdir, { recursive: true });
  writeFileSync(join(seatWorkdir, "hello.txt"), "workspace-data");

  const store = new EventStore(eventsDbPath);
  store.upsertEnvironment(FROM, "default", "local");
  store.upsertEnvironment(FROM, "team-env", "sprites");
  store.upsertEnvironment(OTHER, "default", "local");

  store.registerSession({
    tenant_id: FROM,
    session_id: RUN_SID,
    environment: "default",
    project: "rekey-test",
    provider: "local",
    provider_ref: seatWorkdir,
    workdir: seatWorkdir,
    kind: "run",
  });
  store.registerSession({
    tenant_id: FROM,
    session_id: SETUP_SID,
    environment: "team-env",
    project: "rekey-test",
    provider: "sprites",
    provider_ref: "sprite-ref-1",
    workdir: "/guest/workdir",
    kind: "setup",
  });
  store.registerSession({
    tenant_id: OTHER,
    session_id: OTHER_SID,
    environment: "default",
    project: "other-test",
    provider: "local",
    provider_ref: "/tmp/other",
    workdir: "/tmp/other",
    kind: "run",
  });
  if (opts.targetSession) {
    store.registerSession({
      tenant_id: TO,
      session_id: "sess-target-1",
      environment: "default",
      project: "target-test",
      provider: "local",
      provider_ref: "/tmp/target",
      workdir: "/tmp/target",
      kind: "run",
    });
  }

  store.appendEvent(ev(FROM, RUN_SID, 1, "session.created", { environment: "default", project: "rekey-test", provider: "local" }));
  store.appendEvent(ev(FROM, RUN_SID, 2, "message.posted", { text: "hello from sean" }));
  store.appendEvent(ev(FROM, SETUP_SID, 1, "env.setup_started", { environment: "team-env" }));
  store.appendEvent(
    ev(FROM, SETUP_SID, 2, "env.script_updated", {
      environment: "team-env",
      script: "#!/bin/bash\necho team\n",
      script_revision: 1,
    }),
  );
  store.appendEvent(ev(OTHER, OTHER_SID, 1, "message.posted", { text: "other tenant event" }));

  store.putVaultBootstrap({
    tenant_id: FROM,
    session_id: RUN_SID,
    environment: "default",
    bootstrap_hash: BOOTSTRAP_HASH,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
  });
  store.registerGitHubInstallation(FROM, {
    installationId: "555",
    accountLogin: "rekey-org",
    accountId: "777",
    createdAt: TS,
  });
  store.createMcpToken(FROM, "tok-seed-1", "fake-mcp-token-digest", "seed token");
  store.createMcpToken(OTHER, "tok-seed-other", "fake-other-token-digest", "other token");
  store.insertWakeRecord({
    tenant_id: FROM,
    session_id: RUN_SID,
    condition: "session.completed",
    event_seq: 2,
    detail: { summary: "done" },
    created_at: TS,
  });
  // ENC-810: a settled metering record moves with the tenant too.
  store.insertMeteringRecord({
    tenantId: FROM,
    sessionId: RUN_SID,
    kind: "session",
    environment: "default",
    provider: "local",
    startedAt: TS,
    stoppedAt: TS,
    lifetimeMs: 0,
    activeMs: null,
    rateCardVersion: "v0-unmetered",
    costMicros: 0,
    currency: "USD",
    source: "stop",
    attribution: null,
  });
  store.sessionCheckpoints.insert({
    checkpoint_id: "ckpt-from-1",
    tenant_id: FROM,
    session_id: RUN_SID,
    source_ref: "sprite-ref-1",
    title: "rekey checkpoint",
    environment: "default",
    env_revision: null,
    repo: null,
    branch: "main",
    head_commit: "0123456789abcdef0123456789abcdef01234567",
    dirty_at_capture: false,
    taken_at: TS,
    last_activity_at: TS,
  });
  store.sessionCheckpoints.insert({
    checkpoint_id: "ckpt-other-1",
    tenant_id: OTHER,
    session_id: OTHER_SID,
    source_ref: "/tmp/other",
    title: "other checkpoint",
    environment: "default",
    env_revision: null,
    repo: null,
    branch: null,
    head_commit: null,
    dirty_at_capture: false,
    taken_at: TS,
    last_activity_at: TS,
  });

  const pre = {
    sessions: store.listSessions(FROM),
    envStates: store.listEnvironmentStates(FROM),
    runEvents: store.getEvents(FROM, RUN_SID),
    runState: store.foldSessionState(FROM, RUN_SID),
    wakes: store.listWakeRecords(FROM),
    otherSessions: store.listSessions(OTHER),
    otherEvents: store.getEvents(OTHER, OTHER_SID),
  };
  store.close();

  const broker = new LocalBroker(brokerDbPath, { maxAttempts: 1 });
  await broker.publish(ev(FROM, RUN_SID, 3, "message.posted", { text: "queued sean one" }));
  await broker.publish(ev(FROM, RUN_SID, 4, "message.posted", { text: "queued sean two" }));
  await broker.publish(ev(OTHER, OTHER_SID, 2, "message.posted", { text: "queued other" }));
  const deliveries = await broker.receive(1);
  assert.equal(deliveries.length, 1);
  assert.equal(await broker.nack(deliveries[0].delivery_id, "seeded failure"), "dead_lettered");
  broker.close();

  return {
    dataDir,
    eventsDbPath,
    brokerDbPath,
    workspacesDir,
    pre,
    expectedEvents: {
      environments: 2,
      sessions: 2,
      events: 4,
      session_vault_credentials: 1,
      mcp_tokens: 1,
      github_installations: 1, github_oauth_states: 0, github_oauth_connections: 0, github_installation_repositories: 0,
      metering_records: 1,
      wake_records: 1,
      session_checkpoints: 1,
    },
    expectedBroker: { queue: 1, dlq: 1 },
  };
}

function rekeyArgs(seedResult: SeedResult, dryRun: boolean) {
  return {
    eventsDbPath: seedResult.eventsDbPath,
    brokerDbPath: seedResult.brokerDbPath,
    from: FROM,
    to: TO,
    dryRun,
    workspacesDir: seedResult.workspacesDir,
  };
}

function cleanup(seedResult: SeedResult): void {
  rmSync(seedResult.dataDir, { recursive: true, force: true });
}

test("dry run reports counts and moves no rows", async () => {
  const seeded = await seed();
  try {
    const report = rekeyTenant(rekeyArgs(seeded, true));
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.events, seeded.expectedEvents);
    assert.deepEqual(report.broker, seeded.expectedBroker);
    assert.equal(report.totalRows, 16);
    assert.equal(report.resumed, false);
    assert.equal(report.postChecks.zeroRowsRemainUnderFrom, null);
    assert.equal(report.postChecks.noStaleTenantPaths, null);
    assert.equal(report.postChecks.integrityOk, true);
    assert.equal(report.workspaces?.present, true);
    assert.equal(report.workspaces?.moved, false);

    const store = new EventStore(seeded.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), seeded.pre.sessions, "source rows still present");
    assert.deepEqual(store.listSessions(TO), [], "target tenant still absent");
    store.close();

    const broker = new LocalBroker(seeded.brokerDbPath);
    assert.equal((await broker.listDlq(FROM)).length, 1, "broker DLQ untouched");
    assert.equal((await broker.listDlq(TO)).length, 0);
    broker.close();

    assert.ok(existsSync(join(seeded.workspacesDir, "tenants", FROM)), "workspace dir untouched");
    assert.ok(!existsSync(join(seeded.workspacesDir, "tenants", TO)));
  } finally {
    cleanup(seeded);
  }
});

test("real run moves every table; folds under the new tenant match the old tenant", async () => {
  const seeded = await seed();
  try {
    const report = rekeyTenant(rekeyArgs(seeded, false));
    assert.deepEqual(report.events, seeded.expectedEvents);
    assert.deepEqual(report.broker, seeded.expectedBroker);
    assert.equal(report.totalRows, 16);
    assert.equal(report.resumed, false);
    assert.deepEqual(report.postChecks, {
      zeroRowsRemainUnderFrom: true,
      targetCountsMatch: true,
      noStaleTenantPaths: true,
      integrityOk: true,
    });
    assert.equal(report.resumed, false);
    assert.equal(report.workspaces?.moved, true);
    assert.equal(report.workspaces?.pathsUpdated, 1);

    const store = new EventStore(seeded.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), [], "zero sessions remain under source");
    assert.deepEqual(store.listEnvironments(FROM), [], "zero environments remain under source");
    assert.deepEqual(store.listWakeRecords(FROM), [], "zero wakes remain under source");
    assert.deepEqual(store.getEvents(FROM, RUN_SID), []);

    assert.deepEqual(store.listSessions(TO), seeded.pre.sessions);
    assert.deepEqual(
      normalizeTenantIds(store.listEnvironmentStates(TO)),
      normalizeTenantIds(seeded.pre.envStates),
      "environment folds identical under the new tenant",
    );
    assert.deepEqual(
      normalizeTenantIds(store.getEvents(TO, RUN_SID)),
      normalizeTenantIds(seeded.pre.runEvents),
      "session events identical under the new tenant",
    );
    assert.deepEqual(
      normalizeTenantIds(store.foldSessionState(TO, RUN_SID)),
      normalizeTenantIds(seeded.pre.runState),
      "folded session state identical under the new tenant",
    );
    assert.deepEqual(
      normalizeTenantIds(store.listWakeRecords(TO)),
      normalizeTenantIds(seeded.pre.wakes),
      "wake records moved",
    );

    // Vault credentials moved and still exchange exactly once, under TO only.
    assert.equal(store.exchangeVaultBootstrap(FROM, RUN_SID, BOOTSTRAP_HASH, CREDENTIAL_HASH), null);
    assert.deepEqual(store.exchangeVaultBootstrap(TO, RUN_SID, BOOTSTRAP_HASH, CREDENTIAL_HASH), {
      environment: "default",
    });
    assert.deepEqual(normalizeTenantIds(store.getVaultCredential(TO, CREDENTIAL_HASH)), {
      session_id: RUN_SID,
      environment: "default",
    });

    // Metering records moved with the tenant (ENC-810).
    assert.deepEqual(store.listMeteringRecords(FROM), [], "zero metering records remain under source");
    assert.equal(store.listMeteringRecords(TO).length, 1, "metering record present under target");
    assert.equal(store.listMeteringRecords(TO)[0]?.sessionId, RUN_SID);
    assert.equal(store.listMeteringRecords(TO)[0]?.rateCardVersion, "v0-unmetered");

    // GitHub installation registration moved with the tenant (ENC-808).
    assert.equal(store.getGitHubInstallation(FROM), null);
    assert.deepEqual(store.getGitHubInstallation(TO), {
      installationId: "555",
      accountLogin: "rekey-org",
      accountId: "777",
      createdAt: TS,
    });

    // Session checkpoints moved with the tenant (CAC-116).
    assert.equal(store.sessionCheckpoints.get(FROM, "ckpt-from-1"), null);
    assert.equal(store.sessionCheckpoints.get(TO, "ckpt-from-1")?.session_id, RUN_SID);
    assert.equal(store.sessionCheckpoints.get(OTHER, "ckpt-other-1")?.session_id, OTHER_SID);

    // Bystander tenant untouched.
    assert.deepEqual(store.listSessions(OTHER), seeded.pre.otherSessions);
    assert.deepEqual(store.getEvents(OTHER, OTHER_SID), seeded.pre.otherEvents);
    store.close();

    const broker = new LocalBroker(seeded.brokerDbPath);
    assert.equal((await broker.listDlq(FROM)).length, 0, "DLQ rows moved off the source tenant");
    const dlq = await broker.listDlq(TO);
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].tenant_id, TO);
    assert.equal(await broker.pendingCount(), 2, "queue rows preserved (1 moved, 1 bystander)");
    broker.close();

    // Workspace tree renamed; stored session path rewritten to match.
    const toWorkspace = join(seeded.workspacesDir, "tenants", TO, "sessions", RUN_SID, "workspace");
    assert.ok(existsSync(join(toWorkspace, "hello.txt")), "workspace contents moved");
    assert.ok(!existsSync(join(seeded.workspacesDir, "tenants", FROM)));
    const raw = new DatabaseSync(seeded.eventsDbPath, { readOnly: true });
    const row = raw
      .prepare(`SELECT workdir, provider_ref FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(TO, RUN_SID) as { workdir: string; provider_ref: string };
    raw.close();
    assert.ok(row.workdir.includes(`/tenants/${TO}/`), `workdir rewritten: ${row.workdir}`);
    assert.ok(row.provider_ref.includes(`/tenants/${TO}/`), `provider_ref rewritten: ${row.provider_ref}`);
  } finally {
    cleanup(seeded);
  }
});

test("refusals: identical names, target collision, empty source on second run", async () => {
  const seeded = await seed();
  try {
    assert.throws(
      () => rekeyTenant({ ...rekeyArgs(seeded, false), to: FROM }),
      (err: unknown) => err instanceof RekeyError && /identical/.test(err.message),
    );

    rekeyTenant(rekeyArgs(seeded, false));
    assert.throws(
      () => rekeyTenant(rekeyArgs(seeded, false)),
      (err: unknown) => err instanceof RekeyError && /no rows/.test(err.message),
      "a second run refuses because the source tenant is now empty",
    );
  } finally {
    cleanup(seeded);
  }

  const colliding = await seed({ targetSession: true });
  try {
    assert.throws(
      () => rekeyTenant(rekeyArgs(colliding, false)),
      (err: unknown) => err instanceof RekeyError && /already has rows/.test(err.message),
    );
    const store = new EventStore(colliding.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), colliding.pre.sessions, "collision refusal wrote nothing");
    assert.deepEqual(store.listSessions(TO), ["sess-target-1"]);
    store.close();
  } finally {
    cleanup(colliding);
  }
});

test("missing events DB refuses; missing broker DB is skipped", async () => {
  const seeded = await seed();
  try {
    assert.throws(
      () => rekeyTenant({ ...rekeyArgs(seeded, true), eventsDbPath: join(seeded.dataDir, "nope.db") }),
      (err: unknown) => err instanceof RekeyError && /events database not found/.test(err.message),
    );

    rmSync(seeded.brokerDbPath, { force: true });
    rmSync(`${seeded.brokerDbPath}-wal`, { force: true });
    rmSync(`${seeded.brokerDbPath}-shm`, { force: true });
    const report = rekeyTenant(rekeyArgs(seeded, false));
    assert.equal(report.broker, null, "absent broker DB reported as null");
    assert.deepEqual(report.events, seeded.expectedEvents);
    assert.equal(report.totalRows, 14);
  } finally {
    cleanup(seeded);
  }
});

test("tenant id validation refuses slashes, empty, dotdot, control chars, whitespace, and over-length ids", async () => {
  const seeded = await seed();
  try {
    const badIds: Array<[string, RegExp]> = [
      ["a/b", /path separators/],
      ["a\\b", /path separators/],
      ["", /non-empty/],
      ["..", /path separators or be/],
      [".", /path separators or be/],
      ["a\u0001b", /control characters/],
      [" sean", /surrounding whitespace/],
      ["sean ", /surrounding whitespace/],
      ["x".repeat(256), /255 bytes/],
    ];
    for (const [bad, pattern] of badIds) {
      assert.throws(
        () => rekeyTenant({ ...rekeyArgs(seeded, false), from: bad }),
        (err: unknown) => err instanceof RekeyError && pattern.test(err.message),
        `source id ${JSON.stringify(bad)} refused`,
      );
      assert.throws(
        () => rekeyTenant({ ...rekeyArgs(seeded, false), to: bad }),
        (err: unknown) => err instanceof RekeyError && pattern.test(err.message),
        `target id ${JSON.stringify(bad)} refused`,
      );
    }
  } finally {
    cleanup(seeded);
  }
});

test("workspace target directory already present refuses before touching rows", async () => {
  const seeded = await seed();
  try {
    mkdirSync(join(seeded.workspacesDir, "tenants", TO), { recursive: true });
    assert.throws(
      () => rekeyTenant(rekeyArgs(seeded, false)),
      (err: unknown) => err instanceof RekeyError && /workspace directory already exists/.test(err.message),
    );
    assert.throws(
      () => rekeyTenant(rekeyArgs(seeded, true)),
      (err: unknown) => err instanceof RekeyError && /workspace directory already exists/.test(err.message),
      "dry run refuses identically",
    );
    const store = new EventStore(seeded.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), seeded.pre.sessions, "refusal wrote nothing");
    store.close();
  } finally {
    cleanup(seeded);
  }
});

test("dry-run refusal parity: collision and empty source refuse identically", async () => {
  const colliding = await seed({ targetSession: true });
  try {
    assert.throws(
      () => rekeyTenant(rekeyArgs(colliding, true)),
      (err: unknown) => err instanceof RekeyError && /already has rows/.test(err.message),
    );
  } finally {
    cleanup(colliding);
  }

  const seeded = await seed();
  try {
    for (const dryRun of [true, false]) {
      assert.throws(
        () => rekeyTenant({ ...rekeyArgs(seeded, dryRun), from: "nobody-tenant" }),
        (err: unknown) => err instanceof RekeyError && /no rows/.test(err.message),
        `empty source refuses with dryRun=${dryRun}`,
      );
    }
  } finally {
    cleanup(seeded);
  }
});

test("broker update failure rolls back the events database too", async () => {
  const seeded = await seed();
  try {
    const rawBroker = new DatabaseSync(seeded.brokerDbPath);
    rawBroker.exec(
      `CREATE TRIGGER fail_rekey_queue BEFORE UPDATE OF tenant_id ON queue
       BEGIN SELECT RAISE(ABORT, 'forced broker failure'); END;`,
    );
    rawBroker.close();

    assert.throws(
      () => rekeyTenant(rekeyArgs(seeded, false)),
      (err: unknown) => err instanceof RekeyError && /forced broker failure|rolled back/.test(err.message),
    );

    const store = new EventStore(seeded.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), seeded.pre.sessions, "events rows rolled back");
    assert.deepEqual(store.listSessions(TO), [], "no events rows under target");
    store.close();
    const broker = new LocalBroker(seeded.brokerDbPath);
    assert.equal((await broker.listDlq(FROM)).length, 1, "broker rows also unchanged");
    assert.equal((await broker.listDlq(TO)).length, 0);
    broker.close();
    assert.ok(existsSync(join(seeded.workspacesDir, "tenants", FROM)), "workspace dir untouched");

    const rawCleanup = new DatabaseSync(seeded.brokerDbPath);
    rawCleanup.exec(`DROP TRIGGER fail_rekey_queue;`);
    rawCleanup.close();
    const report = rekeyTenant(rekeyArgs(seeded, false));
    assert.equal(report.totalRows, 16, "re-run succeeds after the failure is cleared");
  } finally {
    cleanup(seeded);
  }
});

test("rename failure after commit attaches the report; a re-run resumes the rename", async () => {
  const seeded = await seed();
  const tenantsDir = join(seeded.workspacesDir, "tenants");
  try {
    chmodSync(tenantsDir, 0o555);
    let caught: unknown = null;
    try {
      rekeyTenant(rekeyArgs(seeded, false));
    } catch (err) {
      caught = err;
    } finally {
      chmodSync(tenantsDir, 0o755);
    }
    assert.ok(caught instanceof RekeyError, "rename failure throws RekeyError");
    assert.match(caught.message, /renaming the workspace directory failed/);
    assert.match(caught.message, /resume the rename/);
    assert.equal(caught.report?.totalRows, 16, "partial report attached to the error");
    assert.equal(caught.report?.workspaces?.moved, false);

    const store = new EventStore(seeded.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), [], "databases committed before the rename");
    assert.equal(store.listSessions(TO).length, 2);
    store.close();
    assert.ok(existsSync(join(tenantsDir, FROM)), "source workspace still present");
    assert.ok(!existsSync(join(tenantsDir, TO)), "target workspace not yet created");

    const resumed = rekeyTenant(rekeyArgs(seeded, false));
    assert.equal(resumed.resumed, true, "second run is the resume path, not an empty-source refusal");
    assert.equal(resumed.totalRows, 16);
    assert.equal(resumed.workspaces?.moved, true);
    assert.equal(resumed.workspaces?.resumed, true);
    assert.deepEqual(resumed.postChecks, {
      zeroRowsRemainUnderFrom: true,
      targetCountsMatch: true,
      noStaleTenantPaths: true,
      integrityOk: true,
    });
    assert.ok(
      existsSync(join(tenantsDir, TO, "sessions", RUN_SID, "workspace", "hello.txt")),
      "workspace contents moved on resume",
    );
    assert.ok(!existsSync(join(tenantsDir, FROM)));
  } finally {
    try {
      chmodSync(tenantsDir, 0o755);
    } catch {
      // Cleanup below still reports the real failure if this throws.
    }
    cleanup(seeded);
  }
});

test("stored paths are rewritten even when the workspace directory is absent", async () => {
  const seeded = await seed();
  try {
    rmSync(join(seeded.workspacesDir, "tenants", FROM), { recursive: true, force: true });
    const report = rekeyTenant(rekeyArgs(seeded, false));
    assert.equal(report.workspaces?.present, false);
    assert.equal(report.workspaces?.moved, false);
    assert.equal(report.workspaces?.pathsUpdated, 1);
    assert.equal(report.postChecks.noStaleTenantPaths, true);

    const raw = new DatabaseSync(seeded.eventsDbPath, { readOnly: true });
    const row = raw
      .prepare(`SELECT workdir, provider_ref FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(TO, RUN_SID) as { workdir: string; provider_ref: string };
    raw.close();
    assert.ok(row.workdir.includes(`/tenants/${TO}/`), `workdir rewritten: ${row.workdir}`);
    assert.ok(row.provider_ref.includes(`/tenants/${TO}/`), `provider_ref rewritten: ${row.provider_ref}`);
  } finally {
    cleanup(seeded);
  }
});

test("a stored path ending exactly in the tenant segment is rewritten", async () => {
  const seeded = await seed();
  try {
    const trailing = join(seeded.workspacesDir, "tenants", FROM);
    const store = new EventStore(seeded.eventsDbPath);
    store.registerSession({
      tenant_id: FROM,
      session_id: "sess-trailing",
      environment: "default",
      project: "rekey-test",
      provider: "local",
      provider_ref: trailing,
      workdir: trailing,
      kind: "run",
    });
    store.close();

    const report = rekeyTenant(rekeyArgs(seeded, false));
    assert.equal(report.totalRows, 17);
    assert.equal(report.workspaces?.pathsUpdated, 2, "middle-segment and trailing-segment rows both rewritten");
    assert.equal(report.postChecks.noStaleTenantPaths, true);

    const raw = new DatabaseSync(seeded.eventsDbPath, { readOnly: true });
    const row = raw
      .prepare(`SELECT workdir, provider_ref FROM sessions WHERE tenant_id = ? AND session_id = ?`)
      .get(TO, "sess-trailing") as { workdir: string; provider_ref: string };
    raw.close();
    const expected = join(seeded.workspacesDir, "tenants", TO);
    assert.equal(row.workdir, expected);
    assert.equal(row.provider_ref, expected);
    assert.ok(!row.workdir.endsWith(`/tenants/${FROM}`));
  } finally {
    cleanup(seeded);
  }
});

test("an unexpected tenant table refuses as a schema mismatch", async () => {
  const seeded = await seed();
  try {
    const raw = new DatabaseSync(seeded.eventsDbPath);
    raw.exec(`CREATE TABLE extra_tenant_rows (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL);`);
    raw.close();
    assert.throws(
      () => rekeyTenant(rekeyArgs(seeded, false)),
      (err: unknown) =>
        err instanceof RekeyError &&
        /unexpected tenant-table set/.test(err.message) &&
        /extra_tenant_rows/.test(err.message),
    );
    const store = new EventStore(seeded.eventsDbPath);
    assert.deepEqual(store.listSessions(FROM), seeded.pre.sessions, "schema refusal wrote nothing");
    store.close();
  } finally {
    cleanup(seeded);
  }
});

test("a corrupt events file surfaces as a wrapped RekeyError with database context", async () => {
  const seeded = await seed();
  try {
    const corruptPath = join(seeded.dataDir, "corrupt-events.db");
    writeFileSync(corruptPath, "this is not a sqlite database");
    assert.throws(
      () => rekeyTenant({ ...rekeyArgs(seeded, true), eventsDbPath: corruptPath }),
      (err: unknown) =>
        err instanceof RekeyError &&
        /events database at/.test(err.message) &&
        err.message.includes(corruptPath),
    );
  } finally {
    cleanup(seeded);
  }
});

test("published checkpoint fields survive re-key byte for byte (ENC-1080)", () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-rekey-ckpt-"));
  const eventsDbPath = join(dataDir, "events.db");
  const sha = "b".repeat(64);
  const sourceRef = "cac-sean-0123456789abcdef-1111222233334444-ckpt";
  try {
    const store = new EventStore(eventsDbPath);
    store.upsertEnvironment(FROM, "cp-env", "sprites");
    store.registerSession({
      tenant_id: FROM,
      session_id: SETUP_SID,
      environment: "cp-env",
      project: "rekey-test",
      provider: "sprites",
      provider_ref: "sprite-ref-1",
      workdir: "/guest/workdir",
      kind: "setup",
    });
    store.appendEvent(
      ev(FROM, SETUP_SID, 1, "env.published", {
        environment: "cp-env",
        version: 1,
        script_revision: 1,
        checkpoint_ref: "ck-1",
        checkpoint_source_ref: sourceRef,
        checkpoint_sha256: sha,
        checkpoint_revision: 3,
        provider: "sprites",
      }),
    );
    const pre = store.foldEnvironmentState(FROM, "cp-env")!;
    assert.equal(pre.published_checkpoint_source_ref, sourceRef);
    store.close();

    rekeyTenant({ eventsDbPath, from: FROM, to: TO, dryRun: false });

    const reopened = new EventStore(eventsDbPath);
    try {
      // Payloads are unchanged by the re-key, so the folded quartet
      // (including the exact source_ref string the boot checkpoint
      // sweep matches on) survives even though the tenant segment
      // embedded in the sprite name predates the re-key.
      const post = reopened.foldEnvironmentState(TO, "cp-env")!;
      assert.equal(post.published_checkpoint_ref, "ck-1");
      assert.equal(post.published_checkpoint_source_ref, sourceRef);
      assert.equal(post.published_checkpoint_sha256, sha);
      assert.equal(post.published_checkpoint_revision, 3);
      assert.deepEqual(normalizeTenantIds(post), normalizeTenantIds(pre));
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
