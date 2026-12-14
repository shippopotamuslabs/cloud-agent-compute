// Tenant re-key tests (ENC-802): seed a temp events.db + broker.db with a
// source tenant and an untouched bystander tenant, then prove the dry run
// writes nothing, the real run moves every table (and the workspace tree)
// with folds under the new tenant matching the old tenant byte for byte,
// and the refusals fire on identical names, target collisions, and an
// empty source.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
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
    JSON.stringify(value, (key, v) => (key === "tenant_id" ? "TENANT" : v)),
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
  store.insertWakeRecord({
    tenant_id: FROM,
    session_id: RUN_SID,
    condition: "session.completed",
    event_seq: 2,
    detail: { summary: "done" },
    created_at: TS,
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
      wake_records: 1,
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

test("dry run reports counts and writes nothing", async () => {
  const seeded = await seed();
  try {
    const report = rekeyTenant(rekeyArgs(seeded, true));
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.events, seeded.expectedEvents);
    assert.deepEqual(report.broker, seeded.expectedBroker);
    assert.equal(report.totalMoved, 12);
    assert.equal(report.postChecks.zeroRowsRemainUnderFrom, null);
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
    assert.equal(report.totalMoved, 12);
    assert.deepEqual(report.postChecks, {
      zeroRowsRemainUnderFrom: true,
      targetCountsMatch: true,
      integrityOk: true,
    });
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
    assert.equal(report.totalMoved, 10);
  } finally {
    cleanup(seeded);
  }
});
