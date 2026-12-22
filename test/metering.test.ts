// ENC-810 metering: settlement at every teardown path, rate-card
// versioning, config parsing, and cross-tenant isolation of
// GET /api/usage. Money math is asserted exactly against injected
// rate cards; timestamps settle from the registry created_at.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { formatRedactedConfig, loadConfig } from "../src/config.js";
import { ACTIVE_GAP_CAP_MS, buildMeteringRecord, computeActiveMs, computeCostMicros, effectiveActiveMs, settlementActiveMs, type MeteringEvent, type RateCard, type UsageWindowBasis } from "../src/metering.js";
import { EventStore, sha256Hex } from "../src/store.js";
import { ownerBreakglassPrincipal, tenantPrincipal, type Principal } from "../src/principal.js";
import type { SessionEvent } from "../src/types.js";
import {
  cleanupTestHarness,
  makeTestHarness,
} from "./helpers/dashboard-harness.js";

const CARD_V1: RateCard = {
  version: "test-v1",
  currency: "USD",
  perMinuteMicros: { local: 60_000, sprites: 120_000 },
};
const CARD_V2: RateCard = {
  version: "test-v2",
  currency: "USD",
  perMinuteMicros: { local: 120_000 },
};
const WIDE = { from: "2020-01-01T00:00:00.000Z", to: "2030-01-01T00:00:00.000Z" };

function makeDaemon(dataDir: string, rateCard?: RateCard): Daemon {
  const daemon = new Daemon({
    dataDir,
    tenantId: "meter-tenant",
    bootstrapTimeoutMs: 10_000,
    bootstrapPollIntervalMs: 50,
    ...(rateCard ? { rateCard } : {}),
  });
  daemon.start();
  return daemon;
}

async function waitFor(label: string, check: () => boolean | Promise<boolean>, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function publishEnv(
  daemon: Daemon,
  principal: Principal,
  name: string,
  script: string,
): Promise<{ setupId: string; set: { script_revision: number; script_sha256: string } }> {
  const setup = await daemon.startSetupSession({ environment: name, principal });
  const set = await daemon.setEnvScript(setup.session_id, script, principal);
  await daemon.requestEnvApproval(setup.session_id, principal);
  await daemon.appendEnvDecision(
    name,
    "approved",
    { script_revision: set.script_revision, script_sha256: set.script_sha256 },
    principal,
  );
  await daemon.publishEnvironment(setup.session_id, principal);
  return { setupId: setup.session_id, set };
}

function envStatus(daemon: Daemon, tenantId: string, name: string): string | null {
  return daemon.store.foldEnvironmentState(tenantId, name)?.status ?? null;
}

test("metering810 computeCostMicros: ceil-to-second integer math, unknown provider costs 0", () => {
  assert.equal(computeCostMicros(0, "local", CARD_V1), 0);
  assert.equal(computeCostMicros(1, "local", CARD_V1), 1000, "1ms ceils to 1s at 60000/min");
  assert.equal(computeCostMicros(59_000, "local", CARD_V1), 59_000);
  assert.equal(computeCostMicros(60_000, "local", CARD_V1), 60_000);
  assert.equal(computeCostMicros(61_000, "local", CARD_V1), 61_000);
  assert.equal(computeCostMicros(60_000, "sprites", CARD_V1), 120_000);
  assert.equal(computeCostMicros(60_000, "mystery-provider", CARD_V1), 0);
  assert.equal(computeCostMicros(60_000, "local", { version: "z", currency: "USD", perMinuteMicros: {} }), 0);
});

void test("metering1140 computeActiveMs: gaps under cap credited fully, long suspended gap capped, fewer than 2 events is 0", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const ev = (seq: number, type: SessionEvent["type"], ms: number): MeteringEvent => ({ seq, type, ts: at(ms), payload: {} });
  assert.equal(computeActiveMs([]), 0);
  assert.equal(computeActiveMs([ev(1, "session.created", 0)]), 0);
  // Gaps under the cap credit in full.
  assert.equal(
    computeActiveMs([ev(1, "session.created", 0), ev(2, "message.posted", 10_000), ev(3, "message.posted", 25_000)]),
    25_000,
  );
  // A 12.7-day suspended gap credits only the cap.
  const day = 86_400_000;
  assert.equal(
    computeActiveMs([ev(1, "session.created", 0), ev(2, "message.posted", 12.7 * day)]),
    ACTIVE_GAP_CAP_MS,
  );
  // Custom cap override.
  assert.equal(
    computeActiveMs([ev(1, "session.created", 0), ev(2, "message.posted", 100_000)], { gapCapMs: 5_000 }),
    5_000,
  );
});

void test("metering1140 computeActiveMs: tool and process spans credited in full, unioned without double count", () => {
  const at = (ms: number) => new Date(ms).toISOString();
  const toolStart: MeteringEvent = { seq: 2, type: "tool_call.started", ts: at(10_000), payload: { call_id: "c1" } };
  const toolEnd: MeteringEvent = { seq: 3, type: "tool_call.finished", ts: at(610_000), payload: { call_id: "c1" } };
  // 600s tool span (over the 75s cap) credited in full; surrounding gaps
  // 0->10s and 610s->620s add 20s. Union is 620s, not span plus capped gaps.
  assert.equal(
    computeActiveMs([
      { seq: 1, type: "session.created", ts: at(0), payload: {} },
      toolStart,
      toolEnd,
      { seq: 4, type: "message.posted", ts: at(620_000), payload: {} },
    ]),
    620_000,
  );
  // Background process span credited in full past the cap.
  assert.equal(
    computeActiveMs([
      { seq: 1, type: "session.created", ts: at(0), payload: {} },
      { seq: 2, type: "process.started", ts: at(0), payload: { process_id: "p1" } },
      { seq: 3, type: "process.exited", ts: at(300_000), payload: { process_id: "p1" } },
    ]),
    300_000,
  );
});

void test("metering1140 buildMeteringRecord prices active ms, not wall-clock lifetime", () => {
  const startedAt = "2026-01-01T00:00:00.000Z";
  const stoppedAt = new Date(Date.parse(startedAt) + 12.7 * 86_400_000).toISOString();
  const rec = buildMeteringRecord({
    tenantId: "meter-tenant",
    sessionId: "sess-suspended",
    kind: "session",
    environment: "default",
    provider: "local",
    startedAt,
    stoppedAt,
    activeMs: 30 * 60_000,
    source: "stop",
    card: CARD_V1,
  });
  assert.equal(rec.lifetimeMs, Math.round(12.7 * 86_400_000));
  assert.equal(rec.activeMs, 1_800_000);
  // 1800s at 60_000 micros/min = 1_800_000 micros exactly.
  assert.equal(rec.costMicros, 1_800_000);
});

void test("metering1140 settlementActiveMs: fewer than two usable events falls back to lifetime, clamp bounds billing", () => {
  const startedAt = "2026-01-01T00:00:00.000Z";
  const stoppedAt = "2026-01-01T01:00:00.000Z";
  const lifetime = 3_600_000;
  const ev = (seq: number, ms: number): MeteringEvent => ({ seq, type: "session.created", ts: new Date(Date.parse(startedAt) + ms).toISOString(), payload: {} });
  assert.equal(settlementActiveMs(null, startedAt, stoppedAt), lifetime);
  assert.equal(settlementActiveMs([], startedAt, stoppedAt), lifetime);
  assert.equal(settlementActiveMs([ev(1, 0)], startedAt, stoppedAt), lifetime, "single-event session settles at lifetime, not zero");
  // Two usable events inside the window derive active time.
  assert.equal(settlementActiveMs([ev(1, 0), ev(2, 10_000)], startedAt, stoppedAt), 10_000);
  // Forged future timestamps outside the window are ignored, leaving <2 usable.
  assert.equal(settlementActiveMs([ev(1, 0), ev(2, 10 * lifetime)], startedAt, stoppedAt), lifetime);
  // The centralized effective fallback: null counts lifetime, both clamped.
  assert.equal(effectiveActiveMs({ activeMs: null, lifetimeMs: lifetime }), lifetime);
  assert.equal(effectiveActiveMs({ activeMs: 99 * lifetime, lifetimeMs: lifetime }), lifetime);
  assert.equal(effectiveActiveMs({ activeMs: -5, lifetimeMs: lifetime }), 0);
});

void test("metering1140 buildMeteringRecord clamps activeMs above lifetime and gap cap is a direct 75s policy constant", () => {
  assert.equal(ACTIVE_GAP_CAP_MS, 75_000, "gap cap is an explicit metering policy constant, decoupled from SSE keepalive");
  const rec = buildMeteringRecord({
    tenantId: "meter-tenant",
    sessionId: "sess-skew",
    kind: "session",
    environment: "default",
    provider: "local",
    startedAt: "2026-01-01T00:00:00.000Z",
    stoppedAt: "2026-01-01T01:00:00.000Z",
    activeMs: 10 * 3_600_000,
    source: "stop",
    card: CARD_V1,
  });
  assert.equal(rec.lifetimeMs, 3_600_000);
  assert.equal(rec.activeMs, 3_600_000, "activeMs clamped to the lifetime window");
  assert.equal(rec.costMicros, computeCostMicros(3_600_000, "local", CARD_V1));
});

void test("metering1143 queryUsage splits metered from legacy: zombie legacy counts wall-clock only in legacy, metered counts once at active time", () => {
  const store = new EventStore(":memory:");
  try {
    const insert = (rec: Parameters<EventStore["insertMeteringRecord"]>[0]): void => {
      assert.equal(store.insertMeteringRecord(rec), true);
    };
    const base = { tenantId: "split-tenant", environment: "default", provider: "local", currency: "USD", source: "stop" as const, attribution: null };
    // Zombie-shaped legacy record: a year of wall-clock, no activeMs.
    const zombieLifetimeMs = 365 * 86_400_000;
    insert({ ...base, sessionId: "zombie", kind: "session", startedAt: "2025-01-01T00:00:00.000Z", stoppedAt: "2026-01-01T00:00:00.000Z", lifetimeMs: zombieLifetimeMs, activeMs: null, rateCardVersion: "test-v1", costMicros: 777 });
    // Metered record: 10 days wall-clock, 30 active minutes, counted once at active time.
    insert({ ...base, sessionId: "metered", kind: "session", startedAt: "2026-01-01T00:00:00.000Z", stoppedAt: "2026-01-11T00:00:00.000Z", lifetimeMs: 10 * 86_400_000, activeMs: 30 * 60_000, rateCardVersion: "test-v1", costMicros: computeCostMicros(30 * 60_000, "local", CARD_V1) });
    insert({ ...base, sessionId: "legacy-setup", kind: "setup", startedAt: "2026-01-02T00:00:00.000Z", stoppedAt: "2026-01-02T01:00:00.000Z", lifetimeMs: 3_600_000, activeMs: null, rateCardVersion: "test-v1", costMicros: 55 });

    const usage = store.queryUsage("split-tenant", "2020-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z");
    assert.equal(usage.windowBasis, "started_at");
    assert.equal(usage.totals.sessions, 1, "only the metered record is a metered session");
    assert.equal(usage.totals.setupSessions, 0);
    assert.equal(usage.totals.verifyRuns, 0);
    assert.equal(usage.totals.activeMs, 30 * 60_000, "metered active time only, no wall-clock, no double count");
    assert.equal(usage.totals.activeMinutes, 30);
    assert.equal(usage.totals.lifetimeMs, 10 * 86_400_000);
    assert.equal(usage.totals.minutes, (10 * 86_400_000) / 60_000);
    assert.equal(usage.totals.costMicros, computeCostMicros(30 * 60_000, "local", CARD_V1), "legacy cost stays out of metered cost");
    assert.deepEqual(usage.legacy, {
      sessions: 1,
      setupSessions: 1,
      verifyRuns: 0,
      lifetimeMs: zombieLifetimeMs + 3_600_000,
      minutes: (zombieLifetimeMs + 3_600_000) / 60_000,
      costMicros: 777 + 55,
    });
    assert.deepEqual(usage.byProvider, [
      { provider: "local", sessions: 1, lifetimeMs: 10 * 86_400_000, activeMs: 30 * 60_000, costMicros: computeCostMicros(30 * 60_000, "local", CARD_V1) },
    ], "byProvider is metered-only, matching totals");
    // Disjointness: metered + legacy sessions account for every record exactly once.
    assert.equal(usage.totals.sessions + usage.legacy.sessions, 2);
    assert.equal(usage.totals.setupSessions + usage.legacy.setupSessions, 1);

    // Only-legacy tenant: metered side is sane zero, no NaN/undefined.
    insert({ ...base, tenantId: "legacy-only", sessionId: "old", kind: "session", startedAt: "2026-01-01T00:00:00.000Z", stoppedAt: "2026-01-01T02:00:00.000Z", lifetimeMs: 7_200_000, activeMs: null, rateCardVersion: "v0-unmetered", costMicros: 0 });
    const legacyOnly = store.queryUsage("legacy-only", "2020-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z");
    assert.deepEqual(legacyOnly.totals, { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, activeMs: 0, minutes: 0, activeMinutes: 0, costMicros: 0 });
    assert.deepEqual(legacyOnly.byProvider, []);
    assert.deepEqual(legacyOnly.byRateCard, []);
    assert.equal(legacyOnly.legacy.sessions, 1);
    assert.equal(legacyOnly.legacy.minutes, 120);

    // Empty tenant: zeros everywhere.
    const empty = store.queryUsage("no-such-tenant", "2020-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z");
    assert.deepEqual(empty.totals, { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, activeMs: 0, minutes: 0, activeMinutes: 0, costMicros: 0 });
    assert.deepEqual(empty.legacy, { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, minutes: 0, costMicros: 0 });
    assert.deepEqual(empty.byProvider, []);
    assert.deepEqual(empty.byRateCard, []);
    for (const v of [empty.totals.minutes, empty.totals.activeMinutes, empty.legacy.minutes]) {
      assert.ok(Number.isFinite(v), "no NaN leaks on empty usage");
    }
  } finally {
    store.close();
  }
});

void test("metering1143 queryUsage stopped_at basis selects by settlement date, not start", () => {
  const store = new EventStore(":memory:");
  try {
    const base = { tenantId: "basis-tenant", environment: "default", provider: "local", currency: "USD", source: "stop" as const, attribution: null };
    // Started before the December window, settled inside it.
    assert.equal(store.insertMeteringRecord({ ...base, sessionId: "settled-inside", kind: "session", startedAt: "2026-11-01T00:00:00.000Z", stoppedAt: "2026-12-10T00:00:00.000Z", lifetimeMs: 39 * 86_400_000, activeMs: 60 * 60_000, rateCardVersion: "test-v1", costMicros: computeCostMicros(60 * 60_000, "local", CARD_V1) }), true);
    // Started inside the window, settled before it (synthetic stopped<started row).
    assert.equal(store.insertMeteringRecord({ ...base, sessionId: "settled-before", kind: "session", startedAt: "2026-12-10T00:00:00.000Z", stoppedAt: "2026-11-05T00:00:00.000Z", lifetimeMs: 3_600_000, activeMs: 30 * 60_000, rateCardVersion: "test-v1", costMicros: computeCostMicros(30 * 60_000, "local", CARD_V1) }), true);

    const from = "2026-12-01T00:00:00.000Z";
    const to = "2027-01-01T00:00:00.000Z";
    const byStopped = store.queryUsage("basis-tenant", from, to, { windowBasis: "stopped_at" });
    assert.equal(byStopped.windowBasis, "stopped_at");
    assert.equal(byStopped.totals.sessions, 1, "only the record settled inside the window counts");
    assert.equal(byStopped.totals.activeMinutes, 60);
    const byStarted = store.queryUsage("basis-tenant", from, to);
    assert.equal(byStarted.windowBasis, "started_at", "default basis stays started_at");
    assert.equal(byStarted.totals.sessions, 1);
    assert.equal(byStarted.totals.activeMinutes, 30, "started_at basis picks the other record entirely");
    // Boundary: stopped_at exactly at `to` is excluded, exactly at `from` included.
    assert.equal(store.insertMeteringRecord({ ...base, sessionId: "at-from", kind: "session", startedAt: "2026-11-15T00:00:00.000Z", stoppedAt: from, lifetimeMs: 16 * 86_400_000, activeMs: 60_000, rateCardVersion: "test-v1", costMicros: 1000 }), true);
    assert.equal(store.insertMeteringRecord({ ...base, sessionId: "at-to", kind: "session", startedAt: "2026-11-15T00:00:00.000Z", stoppedAt: to, lifetimeMs: 47 * 86_400_000, activeMs: 60_000, rateCardVersion: "test-v1", costMicros: 1000 }), true);
    const bounded = store.queryUsage("basis-tenant", from, to, { windowBasis: "stopped_at" });
    assert.equal(bounded.totals.sessions, 2, "[from, to) on stopped_at: at-from in, at-to out");
  } finally {
    store.close();
  }
});

void test("metering1143 queryUsage byRateCard sums to metered totals per card, $0 card keeps minutes at zero cost", () => {
  const store = new EventStore(":memory:");
  try {
    const base = { tenantId: "cards-tenant", environment: "default", provider: "local", currency: "USD", source: "stop" as const, attribution: null };
    const span = { startedAt: "2026-01-01T00:00:00.000Z", stoppedAt: "2026-01-02T00:00:00.000Z", lifetimeMs: 86_400_000 };
    const rows: Array<Parameters<EventStore["insertMeteringRecord"]>[0]> = [
      { ...base, ...span, sessionId: "v1-a", kind: "session", activeMs: 120_000, rateCardVersion: "test-v1", costMicros: computeCostMicros(120_000, "local", CARD_V1) },
      { ...base, ...span, sessionId: "v1-b", kind: "setup", activeMs: 60_000, rateCardVersion: "test-v1", costMicros: computeCostMicros(60_000, "local", CARD_V1) },
      { ...base, ...span, sessionId: "v2-a", kind: "session", activeMs: 180_000, rateCardVersion: "test-v2", costMicros: computeCostMicros(180_000, "local", CARD_V2) },
      // $0 card: real active minutes, zero cost, still its own row.
      { ...base, ...span, sessionId: "v0-a", kind: "session", activeMs: 90_000, rateCardVersion: "v0-unmetered", costMicros: 0 },
      // Legacy record on a priced card: excluded from every per-card row.
      { ...base, ...span, sessionId: "legacy-v1", kind: "session", activeMs: null, rateCardVersion: "test-v1", costMicros: 424242 },
    ];
    for (const row of rows) assert.equal(store.insertMeteringRecord(row), true);

    const usage = store.queryUsage("cards-tenant", "2020-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z");
    assert.deepEqual(usage.byRateCard.map((r) => r.rateCardVersion), ["test-v1", "test-v2", "v0-unmetered"], "rows sorted by cited version");
    const byVersion = new Map(usage.byRateCard.map((r) => [r.rateCardVersion, r]));
    assert.equal(byVersion.get("test-v1")?.sessions, 1);
    assert.equal(byVersion.get("test-v1")?.setupSessions, 1);
    assert.equal(byVersion.get("test-v1")?.verifyRuns, 0);
    assert.equal(byVersion.get("test-v1")?.activeMinutes, 3);
    assert.equal(byVersion.get("test-v1")?.costMicros, computeCostMicros(120_000, "local", CARD_V1) + computeCostMicros(60_000, "local", CARD_V1));
    assert.equal(byVersion.get("test-v2")?.activeMinutes, 3);
    assert.equal(byVersion.get("test-v2")?.costMicros, computeCostMicros(180_000, "local", CARD_V2));
    assert.equal(byVersion.get("v0-unmetered")?.activeMinutes, 1.5, "$0 card contributes its minutes");
    assert.equal(byVersion.get("v0-unmetered")?.costMicros, 0);
    // Exact reconciliation against the metered totals on every summed field.
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.sessions, 0), usage.totals.sessions);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.setupSessions, 0), usage.totals.setupSessions);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.verifyRuns, 0), usage.totals.verifyRuns);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.activeMs, 0), usage.totals.activeMs);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.activeMinutes, 0), usage.totals.activeMinutes);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.costMicros, 0), usage.totals.costMicros);
    assert.equal(usage.legacy.sessions, 1, "legacy record on test-v1 reports only in legacy");
    assert.equal(usage.legacy.costMicros, 424242);
  } finally {
    store.close();
  }
});

void test("metering1143 queryUsage byRateCard splits one version across currencies with exact sums", () => {
  const store = new EventStore(":memory:");
  try {
    const base = { tenantId: "cards-currency-tenant", environment: "default", provider: "local", source: "stop" as const, attribution: null };
    const span = { startedAt: "2026-01-01T00:00:00.000Z", stoppedAt: "2026-01-02T00:00:00.000Z", lifetimeMs: 86_400_000 };
    const rows: Array<Parameters<EventStore["insertMeteringRecord"]>[0]> = [
      { ...base, ...span, sessionId: "usd-session", kind: "session", activeMs: 120_000, rateCardVersion: "test-v1", currency: "USD", costMicros: 1000 },
      { ...base, ...span, sessionId: "usd-verify", kind: "verify", activeMs: 60_000, rateCardVersion: "test-v1", currency: "USD", costMicros: 2000 },
      { ...base, ...span, sessionId: "eur-setup", kind: "setup", activeMs: 180_000, rateCardVersion: "test-v1", currency: "EUR", costMicros: 7000 },
    ];
    for (const row of rows) assert.equal(store.insertMeteringRecord(row), true);

    const usage = store.queryUsage("cards-currency-tenant", "2020-01-01T00:00:00.000Z", "2030-01-01T00:00:00.000Z");
    assert.deepEqual(usage.byRateCard, [
      { rateCardVersion: "test-v1", currency: "EUR", sessions: 0, setupSessions: 1, verifyRuns: 0, activeMs: 180_000, activeMinutes: 3, costMicros: 7000 },
      { rateCardVersion: "test-v1", currency: "USD", sessions: 1, setupSessions: 0, verifyRuns: 1, activeMs: 180_000, activeMinutes: 3, costMicros: 3000 },
    ], "same version under two currencies yields two rows, sorted by version then currency");
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.sessions, 0), usage.totals.sessions);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.setupSessions, 0), usage.totals.setupSessions);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.verifyRuns, 0), usage.totals.verifyRuns);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.activeMs, 0), usage.totals.activeMs);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.activeMinutes, 0), usage.totals.activeMinutes);
    assert.equal(usage.byRateCard.reduce((s, r) => s + r.costMicros, 0), usage.totals.costMicros);
  } finally {
    store.close();
  }
});

void test("metering1143 listMeteringRecords rejects a non-whitelisted window basis before any SQL", () => {
  const store = new EventStore(":memory:");
  try {
    const base = { tenantId: "basis-guard-tenant", environment: "default", provider: "local", currency: "USD", source: "stop" as const, attribution: null };
    assert.equal(store.insertMeteringRecord({ ...base, sessionId: "guarded", kind: "session", startedAt: "2026-01-01T00:00:00.000Z", stoppedAt: "2026-01-01T01:00:00.000Z", lifetimeMs: 3_600_000, activeMs: 60_000, rateCardVersion: "test-v1", costMicros: 1000 }), true);
    for (const bad of ["started_at; DROP TABLE metering_records; --", "session_id", "started_at DESC", ""]) {
      assert.throws(
        () => store.listMeteringRecords("basis-guard-tenant", WIDE.from, WIDE.to, { windowBasis: bad as unknown as UsageWindowBasis }),
        /invalid metering window basis/,
        `basis ${JSON.stringify(bad)} throws`,
      );
    }
    assert.equal(store.listMeteringRecords("basis-guard-tenant", WIDE.from, WIDE.to).length, 1, "metering table untouched after rejected bases");
    assert.equal(store.queryUsage("basis-guard-tenant", WIDE.from, WIDE.to).totals.sessions, 1, "default basis still reads the record");
    assert.equal(store.listMeteringRecords("basis-guard-tenant", WIDE.from, WIDE.to, { windowBasis: "stopped_at" }).length, 1, "stopped_at basis accepted");
  } finally {
    store.close();
  }
});

test("metering810 session stop settles exactly one record with exact cost; settle is idempotent", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-stop-"));
  const daemon = makeDaemon(dataDir, CARD_V1);
  const owner = ownerBreakglassPrincipal("meter-tenant");
  try {
    const created = await daemon.createSession({ environment: "default", principal: owner });
    await daemon.stopSession(created.session_id, owner);

    const records = daemon.store.listMeteringRecords("meter-tenant");
    assert.equal(records.length, 1);
    const rec = records[0];
    assert.equal(rec.sessionId, created.session_id);
    assert.equal(rec.kind, "session");
    assert.equal(rec.provider, "local");
    assert.equal(rec.environment, "default");
    assert.equal(rec.source, "stop");
    assert.equal(rec.rateCardVersion, "test-v1");
    assert.equal(rec.currency, "USD");
    assert.ok(Date.parse(rec.stoppedAt) >= Date.parse(rec.startedAt));
    assert.equal(rec.lifetimeMs, Date.parse(rec.stoppedAt) - Date.parse(rec.startedAt));
    assert.equal(rec.costMicros, computeCostMicros(rec.activeMs ?? rec.lifetimeMs, "local", CARD_V1));

    // Double-settle and stop-then-reconcile keep the first row only.
    assert.equal(daemon.settleSession("meter-tenant", created.session_id, new Date().toISOString(), "stop"), false);
    assert.equal(daemon.settleSession("meter-tenant", created.session_id, new Date().toISOString(), "reconcile"), false);
    assert.equal(daemon.store.listMeteringRecords("meter-tenant").length, 1);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 setup session settles as kind setup through the stop path", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-setup-"));
  const daemon = makeDaemon(dataDir, CARD_V1);
  const owner = ownerBreakglassPrincipal("meter-tenant");
  try {
    const setup = await daemon.startSetupSession({ environment: "meter-setup-env", principal: owner });
    await daemon.stopSession(setup.session_id, owner);
    const records = daemon.store.listMeteringRecords("meter-tenant");
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "setup");
    assert.equal(records[0].sessionId, setup.session_id);
    assert.equal(records[0].environment, "meter-setup-env");
    assert.equal(records[0].source, "stop");
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 unconfigured default card and unknown provider record at cost 0 with version cited", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-zero-"));
  const daemon = makeDaemon(dataDir); // no card: explicit zero-price default
  const owner = ownerBreakglassPrincipal("meter-tenant");
  try {
    const created = await daemon.createSession({ environment: "default", principal: owner });
    await daemon.stopSession(created.session_id, owner);
    const [rec] = daemon.store.listMeteringRecords("meter-tenant");
    assert.equal(rec.rateCardVersion, "v0-unmetered");
    assert.equal(rec.costMicros, 0);
    assert.ok(rec.lifetimeMs >= 0, "real lifetime recorded even at zero price");

    // A registry row naming an unpriced provider still settles, at cost 0.
    daemon.store.registerSession({
      tenant_id: "meter-tenant",
      session_id: "sess-unknown-provider",
      environment: "default",
      project: "p",
      provider: "mystery-provider",
      provider_ref: null,
      workdir: "/tmp/sess-unknown-provider",
      kind: "run",
    });
    assert.equal(
      daemon.settleSession("meter-tenant", "sess-unknown-provider", new Date().toISOString(), "reconcile"),
      true,
    );
    const unknown = daemon.store
      .listMeteringRecords("meter-tenant")
      .find((r) => r.sessionId === "sess-unknown-provider");
    assert.equal(unknown?.provider, "mystery-provider");
    assert.equal(unknown?.costMicros, 0);
    assert.equal(unknown?.rateCardVersion, "v0-unmetered");
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 bootstrap-failure teardown settles with source bootstrap-failure", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-bootfail-"));
  const daemon = makeDaemon(dataDir, CARD_V1);
  const owner = ownerBreakglassPrincipal("meter-tenant");
  try {
    const flag = join(dataDir, "boot-ok-flag");
    writeFileSync(flag, "ok");
    const script = [
      "#!/bin/bash",
      `if [ ! -f '${flag}' ]; then echo missing-flag >&2; exit 9; fi`,
      "echo ok",
    ].join("\n");
    const { setupId } = await publishEnv(daemon, owner, "bootfail-env", script);
    await waitFor("env published", () => envStatus(daemon, "meter-tenant", "bootfail-env") === "published");
    await daemon.stopSession(setupId, owner);

    rmSync(flag);
    const created = await daemon.createSession({ environment: "bootfail-env", principal: owner });
    assert.equal(created.status, "provisioning");
    await waitFor("session failed", () => daemon.getState(created.session_id, owner)?.status === "failed");

    const rec = daemon.store
      .listMeteringRecords("meter-tenant")
      .find((r) => r.sessionId === created.session_id);
    assert.ok(rec, "bootstrap-failure session settled");
    assert.equal(rec.kind, "session");
    assert.equal(rec.source, "bootstrap-failure");
    assert.equal(rec.environment, "bootfail-env");
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 restart then dashboard reconcile settles with source reconcile", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-reconcile-"));
  const owner = ownerBreakglassPrincipal("meter-tenant");
  let daemon = makeDaemon(dataDir, CARD_V1);
  const created = await daemon.createSession({ environment: "default", principal: owner });
  await daemon.shutdown();

  daemon = makeDaemon(dataDir, CARD_V1);
  try {
    assert.equal(daemon.store.listMeteringRecords("meter-tenant").length, 0, "shutdown settles nothing");
    const result = await daemon.stopSessionFromDashboard(created.session_id, owner);
    assert.equal(result.was_live, false);
    assert.equal(result.status, "stopped");
    const records = daemon.store.listMeteringRecords("meter-tenant");
    assert.equal(records.length, 1);
    assert.equal(records[0].source, "reconcile");
    assert.equal(records[0].sessionId, created.session_id);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 publish verify settles with attribution on success and failure, none when VM creation fails", { timeout: 180_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-publish-"));
  const daemon = makeDaemon(dataDir, CARD_V1);
  const owner = ownerBreakglassPrincipal("meter-tenant");
  const verifyRecords = (): ReturnType<typeof daemon.store.listMeteringRecords> =>
    daemon.store.listMeteringRecords("meter-tenant").filter((r) => r.kind === "verify");
  try {
    // Success: exactly one verify record with publish attribution.
    const ok = await publishEnv(daemon, owner, "pub-ok-env", "#!/bin/bash\necho verified\n");
    await waitFor("pub-ok published", () => envStatus(daemon, "meter-tenant", "pub-ok-env") === "published");
    assert.equal(verifyRecords().length, 1);
    const okRec = verifyRecords()[0];
    assert.equal(okRec.environment, "pub-ok-env");
    assert.equal(okRec.provider, "local");
    assert.equal(okRec.source, "publish");
    assert.equal(okRec.rateCardVersion, "test-v1");
    assert.equal(okRec.attribution?.setupSessionId, ok.setupId);
    assert.equal(okRec.attribution?.verifySessionId, okRec.sessionId);
    assert.equal(okRec.attribution?.targetVersion, 1);
    assert.equal(okRec.attribution?.scriptRevision, ok.set.script_revision);
    assert.ok(Date.parse(okRec.stoppedAt) >= Date.parse(okRec.startedAt));

    // Failure (script exits nonzero): exactly one more verify record.
    const bad = await publishEnv(daemon, owner, "pub-bad-env", "#!/bin/bash\nexit 17\n");
    await waitFor("pub-bad back to approved", () => envStatus(daemon, "meter-tenant", "pub-bad-env") === "approved");
    assert.equal(verifyRecords().length, 2);
    const badRec = verifyRecords().find((r) => r.environment === "pub-bad-env");
    assert.equal(badRec?.attribution?.setupSessionId, bad.setupId);
    assert.equal(badRec?.source, "publish");

    // VM-create failure: publish fails but no verify record settles.
    const local = (daemon as unknown as { providers: Map<string, any> }).providers.get("local");
    const origCreate = local.createSession.bind(local);
    local.createSession = async (args: any) => {
      if (args?.purpose === "verify") throw new Error("verify vm boom");
      return origCreate(args);
    };
    try {
      await publishEnv(daemon, owner, "pub-createfail-env", "#!/bin/bash\necho ok\n");
      await waitFor("pub-createfail back to approved", () =>
        envStatus(daemon, "meter-tenant", "pub-createfail-env") === "approved",
      );
    } finally {
      local.createSession = origCreate;
    }
    assert.equal(verifyRecords().length, 2, "no verify record when VM creation threw");
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 rows keep cited card versions across a card swap; usage sums cited costs without repricing", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-pin-"));
  const owner = ownerBreakglassPrincipal("meter-tenant");
  let daemon = makeDaemon(dataDir, CARD_V1);
  const first = await daemon.createSession({ environment: "default", principal: owner });
  await daemon.stopSession(first.session_id, owner);
  await daemon.shutdown();

  daemon = makeDaemon(dataDir, CARD_V2);
  try {
    const second = await daemon.createSession({ environment: "default", principal: owner });
    await daemon.stopSession(second.session_id, owner);

    const records = daemon.store.listMeteringRecords("meter-tenant");
    assert.equal(records.length, 2);
    const byId = new Map(records.map((r) => [r.sessionId, r]));
    assert.equal(byId.get(first.session_id)?.rateCardVersion, "test-v1");
    assert.equal(byId.get(first.session_id)?.costMicros, computeCostMicros(byId.get(first.session_id)!.activeMs ?? byId.get(first.session_id)!.lifetimeMs, "local", CARD_V1));
    assert.equal(byId.get(second.session_id)?.rateCardVersion, "test-v2");
    assert.equal(byId.get(second.session_id)?.costMicros, computeCostMicros(byId.get(second.session_id)!.activeMs ?? byId.get(second.session_id)!.lifetimeMs, "local", CARD_V2));

    const usage = daemon.getUsage(owner, WIDE);
    assert.equal(usage.rateCardVersion, "test-v2", "response carries the current card version");
    assert.equal(usage.totals.sessions, 2);
    assert.equal(usage.totals.costMicros, records.reduce((sum, r) => sum + r.costMicros, 0), "no repricing");
    assert.equal(usage.totals.lifetimeMs, records.reduce((sum, r) => sum + r.lifetimeMs, 0));
    assert.equal(usage.totals.activeMs, records.reduce((sum, r) => sum + (r.activeMs ?? r.lifetimeMs), 0));
    assert.equal(usage.totals.activeMinutes, usage.totals.activeMs / 60_000);
    assert.equal(usage.totals.minutes, usage.totals.lifetimeMs / 60_000, "minutes is the metered records' wall-clock lifetime");
    assert.deepEqual(usage.legacy, { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, minutes: 0, costMicros: 0 }, "both settled records are metered, so legacy stays zero");
    assert.equal(usage.windowBasis, "started_at", "getUsage keeps the started_at basis");
    assert.equal(usage.byRateCard.reduce((sum, r) => sum + r.sessions, 0), usage.totals.sessions, "per-card sessions sum to metered totals");
    assert.equal(usage.byRateCard.reduce((sum, r) => sum + r.costMicros, 0), usage.totals.costMicros, "per-card cost sums to metered totals");
    assert.deepEqual(usage.byProvider, [
      {
        provider: "local",
        sessions: 2,
        lifetimeMs: usage.totals.lifetimeMs,
        activeMs: usage.totals.activeMs,
        costMicros: usage.totals.costMicros,
      },
    ]);
    // A period excluding both starts answers zeros (started_at in [from, to)).
    const empty = daemon.getUsage(owner, { from: "1999-01-01T00:00:00.000Z", to: "1999-02-01T00:00:00.000Z" });
    assert.equal(empty.totals.sessions, 0);
    assert.throws(() => daemon.getUsage(owner, { from: "nope" }), /invalid usage period/);
    assert.throws(
      () => daemon.getUsage(owner, { from: WIDE.to, to: WIDE.from }),
      /invalid usage period/,
    );
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 getUsage normalizes offset/date-only/no-millis bounds to canonical ISO before the range filter", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-normalize-"));
  const daemon = makeDaemon(dataDir, CARD_V1);
  const owner = ownerBreakglassPrincipal("meter-tenant");
  try {
    // One record starting exactly at 2026-12-01T00:00:00.000Z (canonical form).
    const inserted = daemon.store.insertMeteringRecord({
      tenantId: "meter-tenant",
      sessionId: "sess-normalize-boundary",
      kind: "session",
      environment: "default",
      provider: "local",
      startedAt: "2026-12-01T00:00:00.000Z",
      stoppedAt: "2026-12-01T01:00:00.000Z",
      lifetimeMs: 3_600_000,
      activeMs: 3_600_000,
      rateCardVersion: "test-v1",
      costMicros: computeCostMicros(3_600_000, "local", CARD_V1),
      currency: "USD",
      source: "stop",
      attribution: null,
    });
    assert.equal(inserted, true);

    const canonical = daemon.getUsage(owner, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" });
    assert.equal(canonical.totals.sessions, 1, "record at exactly from is included ([from, to))");
    assert.deepEqual(canonical.period, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" });

    // Offset-form from naming the same instant as the record start, plus a
    // date-only to: selects the same row as the canonical bounds, and the
    // echoed period is the canonical window actually queried.
    const offset = daemon.getUsage(owner, { from: "2026-12-01T01:00:00+01:00", to: "2026-12-02" });
    assert.equal(offset.totals.sessions, 1);
    assert.equal(offset.totals.costMicros, canonical.totals.costMicros);
    assert.deepEqual(offset.period, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" });

    // No-milliseconds from at the record start instant.
    const noMillis = daemon.getUsage(owner, {
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
    });
    assert.equal(noMillis.totals.sessions, 1);
    assert.deepEqual(noMillis.period, { from: "2026-12-01T00:00:00.000Z", to: "2026-12-02T00:00:00.000Z" });

    // Bounds naming the record start as `to` exclude it, in offset and
    // date-only form alike ([from, to), compared on parsed instants).
    const toOffset = daemon.getUsage(owner, { from: "2026-11-30", to: "2026-12-01T01:00:00+01:00" });
    assert.equal(toOffset.totals.sessions, 0, "record at exactly to is excluded");
    assert.deepEqual(toOffset.period, { from: "2026-11-30T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" });
    const toDateOnly = daemon.getUsage(owner, { from: "2026-11-30", to: "2026-12-01" });
    assert.equal(toDateOnly.totals.sessions, 0);

    // Invalid-period semantics unchanged, compared on parsed values:
    // offset and date-only spellings of the same instant still throw.
    assert.throws(
      () => daemon.getUsage(owner, { from: "2026-12-01T01:00:00+01:00", to: "2026-12-01" }),
      /invalid usage period/,
    );
    assert.throws(() => daemon.getUsage(owner, { from: "nope", to: "2026-12-02" }), /invalid usage period/);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 boot sweep settles orphaned verify with publish_started startedAt and publish_failed stoppedAt", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-meter-sweep-"));
  const daemon = makeDaemon(dataDir, CARD_V1);
  const tenant = "sweep-tenant";
  try {
    const script = "#!/bin/bash\necho ok\n";
    const sha = sha256Hex(script);
    const startedTs = "2026-01-01T00:00:10.000Z";
    const seed = (seq: number, type: SessionEvent["type"], ts: string, payload: Record<string, unknown>): void => {
      daemon.store.appendEvent({ tenant_id: tenant, session_id: "setup-sweep-1", seq, type, ts, payload });
    };
    daemon.store.upsertEnvironment(tenant, "sweep-env", "local");
    daemon.store.registerSession({
      tenant_id: tenant,
      session_id: "setup-sweep-1",
      environment: "sweep-env",
      project: "sweep-env",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/setup-sweep-1",
      kind: "setup",
    });
    seed(1, "session.created", "2026-01-01T00:00:01.000Z", { environment: "sweep-env", project: "sweep-env", provider: "local", kind: "setup" });
    seed(2, "env.setup_started", "2026-01-01T00:00:02.000Z", { environment: "sweep-env", provider: "local" });
    seed(3, "env.script_updated", "2026-01-01T00:00:03.000Z", { environment: "sweep-env", script, script_revision: 1, script_sha256: sha });
    seed(4, "env.approval_requested", "2026-01-01T00:00:04.000Z", { environment: "sweep-env", script_revision: 1, script_sha256: sha });
    seed(5, "env.approved", "2026-01-01T00:00:05.000Z", { environment: "sweep-env", script_revision: 1, script_sha256: sha });
    seed(6, "env.publish_started", startedTs, {
      environment: "sweep-env",
      provider: "local",
      target_version: 1,
      script_revision: 1,
      script_sha256: sha,
      verify_session_id: "verify-sweep-1",
    });
    assert.equal(daemon.store.foldEnvironmentState(tenant, "sweep-env")?.status, "publishing");

    const result = await daemon.sweepOrphanedPublishes();
    assert.deepEqual(result.failedEnvs, ["sweep-env"]);

    const records = daemon.store.listMeteringRecords(tenant).filter((r) => r.kind === "verify");
    assert.equal(records.length, 1);
    const rec = records[0];
    assert.equal(rec.sessionId, "verify-sweep-1");
    assert.equal(rec.source, "boot-sweep");
    assert.equal(rec.startedAt, startedTs, "startedAt is the publish_started ts");
    const failedEv = daemon.store.getEvents(tenant, "setup-sweep-1").find((e) => e.type === "env.publish_failed");
    assert.ok(failedEv, "sweep emitted publish_failed");
    assert.equal(rec.stoppedAt, failedEv.ts, "stoppedAt is the publish_failed ts");
    assert.equal(rec.attribution?.setupSessionId, "setup-sweep-1");
    assert.equal(rec.attribution?.targetVersion, 1);
    assert.equal(rec.attribution?.scriptRevision, 1);
  } finally {
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("metering810 cross-tenant: B never sees A's usage; tenant comes from the principal only", { timeout: 120_000 }, async () => {
  const h = await makeTestHarness({ dataDirPrefix: "cac-meter-xenant-", rateCard: CARD_V1 });
  const principalA = tenantPrincipal("tenant-a");
  const wideQuery = `from=${WIDE.from}&to=${WIDE.to}`;
  try {
    const created = await h.daemon.createSession({ environment: "default", principal: principalA });
    await h.daemon.stopSession(created.session_id, principalA);

    const usageA = await (await fetch(`${h.base}/api/usage?${wideQuery}`, { headers: h.asA })).json();
    assert.equal(usageA.tenantId, "tenant-a");
    assert.equal(usageA.totals.sessions, 1);
    assert.equal(usageA.rateCardVersion, "test-v1");

    const resB = await fetch(`${h.base}/api/usage?${wideQuery}`, { headers: h.asB });
    const usageB = await resB.json();
    assert.equal(resB.status, 200);
    assert.equal(usageB.tenantId, "tenant-b");
    assert.deepEqual(usageB.totals, {
      sessions: 0,
      setupSessions: 0,
      verifyRuns: 0,
      lifetimeMs: 0,
      activeMs: 0,
      minutes: 0,
      activeMinutes: 0,
      costMicros: 0,
    });
    assert.deepEqual(usageB.byProvider, []);

    // ?tenantId=<A> as B is ignored: B's own (empty) usage answers.
    const usageBSpoof = await (
      await fetch(`${h.base}/api/usage?${wideQuery}&tenantId=tenant-a`, { headers: h.asB })
    ).json();
    assert.equal(usageBSpoof.tenantId, "tenant-b");
    assert.equal(usageBSpoof.totals.sessions, 0);

    // Operator sees only the operator tenant's usage, never A's.
    const usageOwner = await (await fetch(`${h.base}/api/usage?${wideQuery}`, { headers: h.asOwner })).json();
    assert.equal(usageOwner.tenantId, h.owner.tenantId);
    assert.equal(usageOwner.totals.sessions, 0);

    // Default period (current UTC month) includes A's just-settled record.
    const usageDefault = await (await fetch(`${h.base}/api/usage`, { headers: h.asA })).json();
    assert.equal(usageDefault.totals.sessions, 1);

    // Invalid period answers 400 with the standard error shape.
    const bad = await fetch(`${h.base}/api/usage?from=nope&to=${WIDE.to}`, { headers: h.asA });
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(await bad.json()), ["error"]);

    // Store-level isolation: B's list is empty; settling A's session under
    // B inserts nothing (the registry lookup is tenant-scoped).
    assert.equal(h.daemon.store.listMeteringRecords("tenant-a").length, 1);
    assert.deepEqual(h.daemon.store.listMeteringRecords("tenant-b", WIDE.from, WIDE.to), []);
    assert.equal(
      h.daemon.settleSession("tenant-b", created.session_id, new Date().toISOString(), "reconcile"),
      false,
    );
    assert.deepEqual(h.daemon.store.listMeteringRecords("tenant-b"), []);
    assert.equal(h.daemon.store.listMeteringRecords("tenant-a").length, 1);
  } finally {
    await cleanupTestHarness(h);
  }
});

test("metering810 config: cac.json section, CAC_RATE_CARD_JSON override, strict errors, unmasked redacted print", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-meter-cfg-"));
  try {
    // Unconfigured: explicit zero-price default card.
    const dflt = loadConfig({ cwd, env: {} });
    assert.deepEqual(dflt.metering, {
      version: "v0-unmetered",
      currency: "USD",
      perMinuteMicros: { local: 0, sprites: 0, "fly-machines": 0 },
    });

    // cac.json metering section merges over the zero-price defaults.
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({
        metering: { rateCardVersion: "file-v1", currency: "EUR", providers: { local: 60_000, sprites: 90_000 } },
      }),
    );
    const fromFile = loadConfig({ cwd, env: {} });
    assert.equal(fromFile.metering.version, "file-v1");
    assert.equal(fromFile.metering.currency, "EUR");
    assert.equal(fromFile.metering.perMinuteMicros.local, 60_000);
    assert.equal(fromFile.metering.perMinuteMicros.sprites, 90_000);
    assert.equal(fromFile.metering.perMinuteMicros["fly-machines"], 0);

    // CAC_RATE_CARD_JSON replaces the whole card.
    const fromEnv = loadConfig({
      cwd,
      env: {
        CAC_RATE_CARD_JSON: JSON.stringify({
          version: "env-v9",
          currency: "USD",
          perMinuteMicros: { sprites: 42 },
        }),
      },
    });
    assert.deepEqual(fromEnv.metering, { version: "env-v9", currency: "USD", perMinuteMicros: { sprites: 42 } });

    // Rates print unmasked.
    const redacted = formatRedactedConfig(fromFile) as any;
    assert.equal(redacted.metering.version, "file-v1");
    assert.equal(redacted.metering.currency, "EUR");
    assert.equal(redacted.metering.perMinuteMicros.local, 60_000);
    assert.equal(redacted.metering.perMinuteMicros.sprites, 90_000);

    // Strict validation: negative / non-number / fractional prices, empty
    // version, malformed env JSON all throw "config error: ...".
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ metering: { providers: { local: -1 } } }),
    );
    assert.throws(() => loadConfig({ cwd, env: {} }), /config error: metering\.providers\.local/);
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ metering: { providers: { local: "soon" } } }),
    );
    assert.throws(() => loadConfig({ cwd, env: {} }), /config error: metering\.providers\.local/);
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ metering: { rateCardVersion: "" } }),
    );
    assert.throws(() => loadConfig({ cwd, env: {} }), /config error: metering\.rateCardVersion/);
    // Env-override cases run against a valid file so file errors cannot mask them.
    writeFileSync(join(cwd, "cac.json"), JSON.stringify({ metering: { rateCardVersion: "file-v1" } }));
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_RATE_CARD_JSON: "{nope" } }),
      /config error: CAC_RATE_CARD_JSON/,
    );
    assert.throws(
      () =>
        loadConfig({
          cwd,
          env: { CAC_RATE_CARD_JSON: JSON.stringify({ version: "", perMinuteMicros: {} }) },
        }),
      /config error: CAC_RATE_CARD_JSON\.version/,
    );
    assert.throws(
      () =>
        loadConfig({
          cwd,
          env: {
            CAC_RATE_CARD_JSON: JSON.stringify({ version: "v1", perMinuteMicros: { local: -5 } }),
          },
        }),
      /config error: CAC_RATE_CARD_JSON\.perMinuteMicros\.local/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
