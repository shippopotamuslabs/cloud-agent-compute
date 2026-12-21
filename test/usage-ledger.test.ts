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
  HttpUsageLedgerClient, SpendLedger, UsageLedgerError, UsageLedgerGate,
  type ReserveResult, type UsageLedgerClient,
} from "../src/usage-ledger.js";

const CARD: RateCard = { version: "t1", currency: "USD", perMinuteMicros: { local: 60_000 } };

type PendingBlock = { enteredResolve: () => void; blocker: Promise<void> };

/** In-memory ledger: holds minus settled/released must always balance.
 * Opt-in one-shot blocks let a test change the local gate hold while a
 * reserve or release is in flight. */
class FakeLedger implements UsageLedgerClient {
  holds = new Map<string, number>();
  settled = 0;
  released = 0;
  reserveIds: string[] = [];
  releasedIds: string[] = [];
  failWith: UsageLedgerError | null = null;
  shortExpiry = false;
  private reserveBlock: PendingBlock | null = null;
  private releaseBlock: PendingBlock | null = null;
  private requestedIds = new Set<string>();
  /** Arm a one-shot block on the next reserve: it signals `entered` when
   * reached, then waits until the test calls `free()`. */
  blockNextReserve(): { entered: Promise<void>; free: () => void } {
    const armed = this.armBlock();
    this.reserveBlock = armed.pending;
    return armed.handle;
  }
  /** Arm a one-shot block on the next release. */
  blockNextRelease(): { entered: Promise<void>; free: () => void } {
    const armed = this.armBlock();
    this.releaseBlock = armed.pending;
    return armed.handle;
  }
  private armBlock(): { pending: PendingBlock; handle: { entered: Promise<void>; free: () => void } } {
    let enteredResolve: () => void = () => {};
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let blockerResolve: () => void = () => {};
    const blocker = new Promise<void>((resolve) => { blockerResolve = resolve; });
    return { pending: { enteredResolve, blocker }, handle: { entered, free: () => blockerResolve() } };
  }
  private async consumeBlock(pending: PendingBlock | null): Promise<void> {
    if (!pending) return;
    pending.enteredResolve();
    await pending.blocker;
  }
  async reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string }): Promise<ReserveResult> {
    if (this.failWith) throw this.failWith;
    const pending = this.reserveBlock;
    this.reserveBlock = null;
    await this.consumeBlock(pending);
    // A repeated request id (a fresh gate reserve after a settle) mints
    // a distinct reservation, as the real ledger does per reserve call.
    const reservationId = this.requestedIds.has(args.reservationId)
      ? `${args.reservationId}-r${this.reserveIds.length + 1}`
      : args.reservationId;
    this.requestedIds.add(args.reservationId);
    const existing = this.holds.get(reservationId);
    const reservedMicroUsd = existing ?? args.estimatedMicroUsd;
    this.holds.set(reservationId, reservedMicroUsd);
    this.reserveIds.push(reservationId);
    return {
      reservationId, periodKey: "2026-12",
      reservedMicroUsd,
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
    const pending = this.releaseBlock;
    this.releaseBlock = null;
    await this.consumeBlock(pending);
    this.releasedIds.push(args.reservationId);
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
  assert.equal(await gate.extendOnActivity("s1", CARD), true);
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
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(releaseCalls, 1);
  assert.equal(gate.getHold("s1")?.extensions, 1);
  assert.equal(ledger.holds.size, 1);
});

void test("heartbeat: a hold settled mid-extension frees the orphaned re-reserve", async () => {
  const ledger = new FakeLedger();
  ledger.shortExpiry = true;
  let now = 0;
  const gate = new UsageLedgerGate({ client: ledger, holdTtlMs: 1000, now: () => now });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 900;
  const block = ledger.blockNextReserve();
  const extending = gate.extendOnActivity("s1", CARD);
  await block.entered;
  assert.equal(await gate.settle("s1", 100, "completed"), true, "local hold goes away mid-extension");
  block.free();
  assert.equal(await extending, false);
  assert.deepEqual(ledger.releasedIds, [ledger.reserveIds[0], ledger.reserveIds[1]],
    "old hold released, then the orphaned new reservation released");
  assert.equal(ledger.holds.size, 0, "no reservation leaks server-side");
  assert.equal(gate.getHold("s1"), undefined);
});

void test("heartbeat: a hold replaced mid-extension keeps the new hold and frees the orphan", async () => {
  const ledger = new FakeLedger();
  ledger.shortExpiry = true;
  let now = 0;
  const gate = new UsageLedgerGate({ client: ledger, holdTtlMs: 1000, now: () => now });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 900;
  const block = ledger.blockNextReserve();
  const extending = gate.extendOnActivity("s1", CARD);
  await block.entered;
  await gate.settle("s1", 100, "completed");
  const fresh = await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  block.free();
  assert.equal(await extending, true, "a live hold remains");
  const orphanId = ledger.reserveIds.find((id) => id.includes("-x"))!;
  assert.ok(ledger.releasedIds.includes(orphanId), "orphaned re-reserve released");
  assert.equal(gate.getHold("s1")?.reservationId, fresh.reservationId, "the replacement hold is untouched");
  assert.deepEqual([...ledger.holds.keys()], [fresh.reservationId]);
});

void test("heartbeat: a hold settled during the orphan release reports no live hold", async () => {
  const ledger = new FakeLedger();
  ledger.shortExpiry = true;
  let now = 0;
  const gate = new UsageLedgerGate({ client: ledger, holdTtlMs: 1000, now: () => now });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 900;
  const reserveBlock = ledger.blockNextReserve();
  const extending = gate.extendOnActivity("s1", CARD);
  await reserveBlock.entered;
  await gate.settle("s1", 100, "completed");
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  const releaseBlock = ledger.blockNextRelease();
  reserveBlock.free();
  await releaseBlock.entered;
  assert.equal(await gate.settle("s1", 100, "completed"), true, "replacement hold goes away during the orphan release");
  releaseBlock.free();
  assert.equal(await extending, false, "the returned boolean reflects the settle during the orphan release");
  const orphanId = ledger.reserveIds.find((id) => id.includes("-x"))!;
  assert.ok(ledger.releasedIds.includes(orphanId), "orphaned re-reserve released");
  assert.equal(gate.getHold("s1"), undefined);
  assert.equal(ledger.holds.size, 0, "no reservation leaks server-side");
});

void test("heartbeat: a failed orphan release is reported through the gate onError", async () => {
  const ledger = new FakeLedger();
  ledger.shortExpiry = true;
  const errors: string[] = [];
  let now = 0;
  const gate = new UsageLedgerGate({ client: ledger, holdTtlMs: 1000, now: () => now, onError: (msg) => errors.push(msg) });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 900;
  const block = ledger.blockNextReserve();
  const extending = gate.extendOnActivity("s1", CARD);
  await block.entered;
  await gate.settle("s1", 100, "completed");
  const origRelease = ledger.release.bind(ledger);
  ledger.release = async (args) => {
    if (args.reservationId.includes("-x")) throw new Error("release boom");
    await origRelease(args);
  };
  block.free();
  assert.equal(await extending, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /orphaned hold release failed \(session s1\): release boom/);
});

void test("heartbeat: expired hold with a failed release is lost", async () => {
  const ledger = new FakeLedger();
  let now = 0;
  const gate = gateWith(ledger, { holdTtlMs: 1000, now: () => now });
  ledger.shortExpiry = true;
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  now = 1000;
  ledger.failWith = new UsageLedgerError("unavailable", null);
  assert.equal(await gate.extendOnActivity("s1", CARD), false);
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

void test("spend ledger: a failed settle is reported, not swallowed", async () => {
  const ledger = new FakeLedger();
  const errors: string[] = [];
  const gate = gateWith(ledger, { onError: (msg: string) => errors.push(msg) });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  const spend = new SpendLedger(gate);
  ledger.failWith = new UsageLedgerError("unavailable", null);
  spend.settle("s1", 500, "aborted");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /spend ledger settle failed \(session s1\)/);
  assert.ok(gate.getHold("s1"), "hold kept for the sweeper");
  ledger.failWith = null;
  spend.settle("s1", 500, "aborted");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 1, "a successful settle reports nothing");
  assert.equal(gate.getHold("s1"), undefined);
});

void test("spend ledger: a failed release is reported, not swallowed", async () => {
  const ledger = new FakeLedger();
  const errors: string[] = [];
  const gate = gateWith(ledger, { onError: (msg: string) => errors.push(msg) });
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  const spend = new SpendLedger(gate);
  ledger.failWith = new UsageLedgerError("unavailable", null);
  spend.release("s1");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /spend ledger release failed \(session s1\)/);
  assert.ok(gate.getHold("s1"), "hold kept for the sweeper");
  ledger.failWith = null;
  spend.release("s1");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 1, "a successful release reports nothing");
  assert.equal(gate.getHold("s1"), undefined);
});

void test("spend ledger: a throwing gate reports settle and release errors with their message", async () => {
  const errors: string[] = [];
  const stub = {
    settle: () => Promise.reject(new Error("ledger unreachable")),
    release: () => Promise.reject(new Error("ledger unreachable")),
    reportError: (msg: string) => errors.push(msg),
  } as unknown as UsageLedgerGate;
  const spend = new SpendLedger(stub);
  spend.settle("s9", 1, "aborted");
  spend.release("s9");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(errors.length, 2);
  assert.match(errors[0], /spend ledger settle failed \(session s9\): ledger unreachable/);
  assert.match(errors[1], /spend ledger release failed \(session s9\): ledger unreachable/);
});

void test("spend ledger: failures reach stderr by default", async () => {
  const ledger = new FakeLedger();
  const gate = gateWith(ledger);
  await gate.reserve({ key: "s1", uid: "u1", tenantId: "u1", provider: "local", card: CARD });
  const spend = new SpendLedger(gate);
  ledger.failWith = new UsageLedgerError("unavailable", null);
  const written: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk: string | Uint8Array) => {
    written.push(chunk.toString());
    return true;
  };
  try {
    spend.settle("s1", 500, "aborted");
    await new Promise((r) => setTimeout(r, 10));
  } finally {
    process.stderr.write = origWrite;
  }
  assert.match(written.join(""), /spend ledger settle failed \(session s1\)/);
});
