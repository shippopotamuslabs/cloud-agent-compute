// ENC-811: reserve/settle/release accounting over the full lifecycle,
// the fail-closed matrix, heartbeat extension, and cap enforcement.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { EntitlementGate } from "../src/entitlement.js";
import type { RateCard } from "../src/metering.js";
import { tenantPrincipal } from "../src/principal.js";
import {
  HttpUsageLedgerClient, UsageLedgerError, UsageLedgerGate,
  type ReserveResult, type UsageLedgerClient,
} from "../src/usage-ledger.js";

const CARD: RateCard = { version: "t1", currency: "USD", perMinuteMicros: { local: 60_000 } };

/** In-memory ledger: holds minus settled/released must always balance. */
class FakeLedger implements UsageLedgerClient {
  holds = new Map<string, number>();
  settled = 0;
  released = 0;
  failWith: UsageLedgerError | null = null;
  shortExpiry = false;
  async reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string }): Promise<ReserveResult> {
    if (this.failWith) throw this.failWith;
    const existing = this.holds.get(args.reservationId);
    return {
      reservationId: args.reservationId, periodKey: "2026-12",
      reservedMicroUsd: existing ?? args.estimatedMicroUsd,
      expiresAtMillis: this.shortExpiry ? 1000 : Date.now() + 1_200_000,
    };
  }
  async settle(args: { uid: string; reservationId: string; actualMicroUsd?: number }): Promise<void> {
    if (this.failWith) throw this.failWith;
    const held = this.holds.get(args.reservationId) ?? 0;
    this.settled += args.actualMicroUsd ?? held;
    this.holds.delete(args.reservationId);
  }
  async release(args: { uid: string; reservationId: string }): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.released += this.holds.get(args.reservationId) ?? 0;
    this.holds.delete(args.reservationId);
  }
  track(gateHoldId: string, amount: number): void { this.holds.set(gateHoldId, amount); }
}

function gateWith(ledger: FakeLedger, opts: Record<string, unknown> = {}): UsageLedgerGate {
  // Mirror reserve bookkeeping into the fake ledger holds.
  const orig = ledger.reserve.bind(ledger);
  ledger.reserve = async (a) => { const r = await orig(a); ledger.holds.set(r.reservationId, r.reservedMicroUsd); return r; };
  return new UsageLedgerGate({ client: ledger, ...opts });
}

test("lifecycle: reserve sizes from the rate card, settle charges the actual, nothing leaks", async () => {
  const ledger = new FakeLedger();
  const gate = gateWith(ledger, { estimatedLifetimeMs: 3_600_000 });
  const hold = await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  assert.equal(hold.estimatedMicroUsd, 3_600_000, "60 minutes at 60000 micros per minute");
  assert.equal(await gate.settle("s1", 12_345, "completed"), true);
  assert.equal(ledger.settled, 12_345);
  assert.equal(ledger.holds.size, 0);
  assert.equal(gate.liveCount("u1"), 0);
});

test("release path: no actual settles nothing and frees the full hold", async () => {
  const ledger = new FakeLedger();
  const gate = gateWith(ledger);
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  assert.equal(await gate.release("s1"), true);
  assert.equal(ledger.settled, 0);
  assert.equal(ledger.released, 3_600_000);
  assert.equal(ledger.holds.size, 0);
});

test("crash path: a failed settle keeps the hold and the sweeper retries it", async () => {
  const ledger = new FakeLedger();
  let now = 1_000_000;
  const gate = gateWith(ledger, { maxLifetimeMs: 1000, now: () => now });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  ledger.failWith = new UsageLedgerError("unavailable", null);
  assert.equal(await gate.settle("s1", 500, "aborted"), false);
  assert.equal(gate.liveCount("u1"), 1, "hold survives for the sweeper");
  ledger.failWith = null;
  now += 2000;
  const swept = await gate.sweep();
  assert.deepEqual(swept.settled, [{ key: "s1", tenantId: "u1" }]);
  assert.equal(gate.liveCount("u1"), 0);
  assert.equal(ledger.holds.size, 0);
});

test("caps: live-session cap denies the next reserve with a plain reason", async () => {
  const ledger = new FakeLedger();
  const gate = gateWith(ledger, { maxLivePerTenant: 2 });
  await gate.reserve({ key: "a", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  await gate.reserve({ key: "b", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  await assert.rejects(
    gate.reserve({ key: "c", uid: "u1", tenantId: "u1", provider: "local", card: CARD }),
    /stop one before starting another/,
  );
  await gate.reserve({ key: "c", uid: "u2", tenantId: "u2", provider: "local", card: CARD });
});

test("heartbeat: extension swaps an expiring hold for a fresh one", async () => {
  const ledger = new FakeLedger();
  let now = 0;
  const gate = gateWith(ledger, { holdTtlMs: 1000, now: () => now });
  ledger.shortExpiry = true;
  const hold = await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  assert.equal(hold.expiresAtMillis, 1000);
  now = 900;
  assert.equal(await gate.extendOnActivity("s1", CARD), "extended");
  const after = gate.getHold("s1")!;
  assert.equal(after.extensions, 1);
  assert.match(after.reservationId, /-x1$/);
  assert.equal(ledger.holds.size, 1, "old hold released, new hold tracked");
});

void test("heartbeat: concurrent extensions join one release and reserve", async () => {
  const ledger = new FakeLedger();
  let now = 0;
  const gate = gateWith(ledger, { holdTtlMs: 1000, now: () => now });
  ledger.shortExpiry = true;
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 900;
  let releaseCalls = 0;
  const origRelease = ledger.release.bind(ledger);
  ledger.release = async (args) => {
    releaseCalls += 1;
    await new Promise((r) => setTimeout(r, 30));
    return origRelease(args);
  };
  const [a, b] = await Promise.all([
    gate.extendOnActivity("s1", CARD),
    gate.extendOnActivity("s1", CARD),
  ]);
  assert.equal(a, "extended");
  assert.equal(b, "extended");
  assert.equal(releaseCalls, 1);
  assert.equal(gate.getHold("s1")?.extensions, 1);
  assert.equal(ledger.holds.size, 1);
});

void test("heartbeat: expired hold with a failed release is lost", async () => {
  const ledger = new FakeLedger();
  let now = 0;
  const gate = gateWith(ledger, { holdTtlMs: 1000, now: () => now });
  ledger.shortExpiry = true;
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 1000;
  ledger.failWith = new UsageLedgerError("unavailable", null);
  assert.equal(await gate.extendOnActivity("s1", CARD), "lost");
  assert.ok(gate.getHold("s1"), "failed release keeps the hold for retry");
});

function httpClient(handler: (url: string, init: RequestInit) => Promise<Response>): HttpUsageLedgerClient {
  return new HttpUsageLedgerClient({
    url: "https://ledger.example/usageLedgerApi",
    tokenProvider: async () => "test-token",
    fetchFn: handler as typeof fetch,
  });
}
const jsonRes = (status: number, body: unknown): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

test("wire: reserve posts the contract body and parses the contract reply", async () => {
  let sent: Record<string, unknown> = {};
  const client = httpClient(async (_url, init) => {
    sent = JSON.parse(String(init.body)) as Record<string, unknown>;
    assert.equal((init.headers as Record<string, string>).authorization, "Bearer test-token");
    return jsonRes(200, { ok: true, reservationId: "r1", periodKey: "2026-12", reservedMicroUsd: 42, expiresAtMillis: 9, alreadyReserved: false, remainingMicroUsd: 7 });
  });
  const r = await client.reserve({ uid: "u1", estimatedMicroUsd: 42, reservationId: "r1", holdTtlMs: 1000 });
  assert.equal(sent.action, "reserve");
  assert.equal(sent.kind, "compute");
  assert.equal(r.periodKey, "2026-12");
});

test("fail-closed matrix: 402, 401, 500, network, and malformed all deny", async () => {
  const cases: Array<[string, (u: string, i: RequestInit) => Promise<Response>, string]> = [
    ["402 pool empty", async () => jsonRes(402, { ok: false, code: "allowance_exhausted", message: "x" }), "allowance_exhausted"],
    ["401 unauthenticated", async () => jsonRes(401, { ok: false, code: "unauthenticated", message: "x" }), "unauthenticated"],
    ["500 internal", async () => jsonRes(500, { ok: false, code: "internal", message: "x" }), "unavailable"],
    ["network down", async () => { throw new Error("boom"); }, "unavailable"],
    ["malformed 200", async () => jsonRes(200, { ok: true }), "unavailable"],
  ];
  for (const [label, handler, code] of cases) {
    const client = httpClient(handler);
    await assert.rejects(
      client.reserve({ uid: "u1", estimatedMicroUsd: 1, reservationId: "r" }),
      (err: unknown) => err instanceof UsageLedgerError && err.code === code,
      label,
    );
  }
});

test("daemon: a denied reserve blocks session creation before any provider spend", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-811-"));
  try {
    const ledger = new FakeLedger();
    ledger.failWith = new UsageLedgerError("allowance_exhausted", 402);
    const gate = gateWith(ledger);
    const daemon = new Daemon({
      dataDir: dir, tenantId: "owner-t", usageLedgerGate: gate,
      entitlementGate: new EntitlementGate({ overrideUids: ["tenant-a"] }),
      rateCard: CARD,
    });
    daemon.start();
    await assert.rejects(
      daemon.createSession({ principal: tenantPrincipal("tenant-a") }),
      /shared usage pool is empty/,
    );
    assert.equal(daemon.listSessions(tenantPrincipal("tenant-a")).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("daemon: reserve then stop settles the ledger from the metering record", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cac-811-"));
  try {
    const ledger = new FakeLedger();
    const gate = gateWith(ledger);
    const daemon = new Daemon({
      dataDir: dir, tenantId: "owner-t", usageLedgerGate: gate,
      entitlementGate: new EntitlementGate({ overrideUids: ["tenant-a"] }),
      rateCard: CARD,
    });
    daemon.start();
    const principal = tenantPrincipal("tenant-a");
    const created = await daemon.createSession({ principal });
    assert.equal(gate.liveCount("tenant-a"), 1);
    await daemon.stopSession(created.session_id, principal);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(gate.liveCount("tenant-a"), 0, "hold settled at stop");
    assert.equal(ledger.holds.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
