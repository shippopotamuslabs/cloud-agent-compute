// Usage ledger client (ENC-811): CAC side of the ENC-741 shared pool.
// The ledger lives in Enclave Firebase; CAC keeps no second copy. Wire
// contract (functions/src/inference/usageLedgerApi.ts, verified on
// Enclave main): one POST endpoint, JSON body {action, uid, ...},
// action in reserve|settle|release|getUsage (the client uses the first three; getUsage stays a server-side read), Authorization: Bearer
// <Google OIDC ID token> for the pinned caller service account with the
// function URL as audience. Every failure is fail-closed: callers deny
// the spend with a plain reason. A 401 (caller/audience config unset on
// the server, the ENC-1040 live state) is a denial, never a retry loop.

import { CachedTokenSource, exchangeServiceAccountJwt, signServiceAccountJwt } from "./service-account-token.js";
import { computeCostMicros, type RateCard } from "./metering.js";
import { isOwnerBreakglass, type Principal } from "./principal.js";

export type LedgerFailureCode =
  | "allowance_exhausted" | "unauthenticated" | "invalid_request"
  | "reservation_id_reused" | "method_not_allowed" | "internal" | "unavailable";

export class UsageLedgerError extends Error {
  readonly code: LedgerFailureCode;
  readonly status: number | null;
  constructor(code: LedgerFailureCode, status: number | null, detail?: string) {
    super(
      code === "allowance_exhausted" ? (detail ?? "the shared usage pool is empty for this period; sessions resume when the allowance renews")
      : code === "unauthenticated" ? "the usage ledger rejected the daemon credentials; session creation is paused until the operator fixes the ledger sign-in"
      : code === "unavailable" ? "the usage ledger is unreachable; session creation is paused until it answers again"
      : `the usage ledger refused the request (${code})${detail ? `: ${detail}` : ""}`,
    );
    this.name = "UsageLedgerError";
    this.code = code;
    this.status = status;
  }
}

export interface ReserveResult {
  reservationId: string; periodKey: string; reservedMicroUsd: number;
  expiresAtMillis: number;
}

export interface UsageLedgerClient {
  reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string; holdTtlMs?: number; note?: string }): Promise<ReserveResult>;
  settle(args: { uid: string; reservationId: string; periodKey?: string; outcome: "completed" | "aborted"; actualMicroUsd?: number }): Promise<void>;
  release(args: { uid: string; reservationId: string; periodKey?: string }): Promise<void>;
}

export type TokenProvider = () => Promise<string>;

/** Mints Google OIDC ID tokens for one service account via the shared
 * jwt-bearer exchange with a target_audience claim (the ledger URL).
 * The caller service account has its own key, configured for the
 * ledger alone; no other credential domain is reused here. */
export class ServiceAccountIdTokenProvider {
  private readonly source: CachedTokenSource;
  constructor(private opts: {
    clientEmail: string; privateKeyPem: string; audience: string;
    tokenUrl?: string; fetchFn?: typeof fetch; now?: () => number;
  }) {
    const now = opts.now ?? (() => Date.now());
    this.source = new CachedTokenSource(async () => {
      const tokenUrl = opts.tokenUrl ?? "https://oauth2.googleapis.com/token";
      const assertion = signServiceAccountJwt({
        clientEmail: opts.clientEmail, privateKeyPem: opts.privateKeyPem,
        tokenUrl, claims: { sub: opts.clientEmail, target_audience: opts.audience }, nowMs: now(),
      });
      try {
        return await exchangeServiceAccountJwt({ tokenUrl, assertion, field: "id_token", fetchFn: opts.fetchFn ?? fetch });
      } catch { throw new UsageLedgerError("unavailable", null); }
    }, now);
  }
  async getToken(): Promise<string> { return this.source.getToken(); }
}

const KNOWN_CODES: ReadonlySet<string> = new Set([
  "allowance_exhausted", "unauthenticated", "invalid_request",
  "reservation_id_reused", "method_not_allowed", "internal",
]);

export class HttpUsageLedgerClient implements UsageLedgerClient {
  constructor(private opts: {
    url: string; tokenProvider: TokenProvider; timeoutMs?: number; fetchFn?: typeof fetch;
  }) {}
  private async call(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const fetchFn = this.opts.fetchFn ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs ?? 5000);
    let res: Response;
    try {
      const token = await this.opts.tokenProvider();
      res = await fetchFn(this.opts.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body), signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof UsageLedgerError) throw err;
      throw new UsageLedgerError("unavailable", null);
    } finally { clearTimeout(timer); }
    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (res.status === 200 && parsed && parsed.ok === true) return parsed;
    const codeRaw = parsed && typeof parsed.code === "string" ? parsed.code : "";
    const code: LedgerFailureCode = codeRaw === "internal" ? "unavailable" : KNOWN_CODES.has(codeRaw)
      ? (codeRaw as LedgerFailureCode)
      : res.status === 402 ? "allowance_exhausted"
      : res.status === 401 ? "unauthenticated"
      : res.status >= 500 ? "unavailable" : "invalid_request";
    throw new UsageLedgerError(code, res.status);
  }
  async reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string; holdTtlMs?: number; note?: string }): Promise<ReserveResult> {
    const r = await this.call({
      action: "reserve", uid: args.uid, kind: "compute",
      estimatedMicroUsd: args.estimatedMicroUsd, reservationId: args.reservationId,
      ...(args.holdTtlMs !== undefined ? { holdTtlMs: args.holdTtlMs } : {}),
      ...(args.note ? { note: args.note } : {}),
    });
    if (typeof r.reservationId !== "string" || typeof r.periodKey !== "string"
      || typeof r.reservedMicroUsd !== "number" || typeof r.expiresAtMillis !== "number") {
      throw new UsageLedgerError("unavailable", 200);
    }
    return {
      reservationId: r.reservationId, periodKey: r.periodKey,
      reservedMicroUsd: r.reservedMicroUsd, expiresAtMillis: r.expiresAtMillis,
    };
  }
  async settle(args: { uid: string; reservationId: string; periodKey?: string; outcome: "completed" | "aborted"; actualMicroUsd?: number }): Promise<void> {
    await this.call({
      action: "settle", uid: args.uid, reservationId: args.reservationId, outcome: args.outcome,
      ...(args.periodKey ? { periodKey: args.periodKey } : {}),
      ...(args.actualMicroUsd !== undefined ? { actualMicroUsd: Math.max(0, Math.floor(args.actualMicroUsd)) } : {}),
    });
  }
  async release(args: { uid: string; reservationId: string; periodKey?: string }): Promise<void> {
    await this.call({
      action: "release", uid: args.uid, reservationId: args.reservationId,
      ...(args.periodKey ? { periodKey: args.periodKey } : {}),
    });
  }
}

/** Gate defaults, resolved once here (ENC-811). */
export const LEDGER_DEFAULTS = {
  maxLivePerTenant: 3,
  maxLifetimeMs: 4 * 3_600_000,
  estimatedLifetimeMs: 3_600_000,
  holdTtlMs: 1_200_000,
} as const;

export interface LedgerHold {
  readonly key: string; readonly uid: string; readonly tenantId: string; reservationId: string;
  periodKey: string; estimatedMicroUsd: number; expiresAtMillis: number;
  startedAtMs: number; provider: string; extensions: number;
}

export interface UsageLedgerGateOptions {
  client: UsageLedgerClient;
  /** Max simultaneous live holds per tenant. Default 3. */
  maxLivePerTenant?: number;
  /** Max session lifetime in ms; the sweeper settles past it. Default 4h. */
  maxLifetimeMs?: number;
  /** Lifetime estimate used to size a reserve. Default 60min. */
  estimatedLifetimeMs?: number;
  /** Hold TTL sent to the ledger. Default 20min (the server default). */
  holdTtlMs?: number;
  now?: () => number;
  /** Receives ledger failures the gate reports: orphaned-hold release
   * failures here, and SpendLedger settle/release failures, which
   * delegate to this same reporter. The default writes one line to
   * stderr; the line carries the session key and the error message only. */
  onError?: (message: string) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Daemon-side gate: caps, sizing, heartbeat extension, and final
 * accounting over a UsageLedgerClient. Holds live in memory; a daemon
 * crash leaves server-side holds to expire on their TTL, and the
 * sweeper settles or releases every hold it still tracks, so tracked
 * holds never leak.
 */
export class UsageLedgerGate {
  private readonly holds = new Map<string, LedgerHold>();
  private readonly pending = new Map<string, Promise<LedgerHold>>();
  private readonly extending = new Map<string, Promise<boolean>>();
  private readonly now: () => number;
  private readonly maxLivePerTenant: number;
  private readonly maxLifetimeMs: number;
  private readonly estimatedLifetimeMs: number;
  private readonly holdTtlMs: number;
  private readonly onError: (message: string) => void;
  constructor(private opts: UsageLedgerGateOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.maxLivePerTenant = opts.maxLivePerTenant ?? LEDGER_DEFAULTS.maxLivePerTenant;
    this.maxLifetimeMs = opts.maxLifetimeMs ?? LEDGER_DEFAULTS.maxLifetimeMs;
    this.estimatedLifetimeMs = opts.estimatedLifetimeMs ?? LEDGER_DEFAULTS.estimatedLifetimeMs;
    this.holdTtlMs = opts.holdTtlMs ?? LEDGER_DEFAULTS.holdTtlMs;
    this.onError = opts.onError ?? ((msg) => process.stderr.write(`${msg}\n`));
  }

  /** The gate's one error reporter; SpendLedger delegates here so every
   * ledger failure reaches the same seam. */
  reportError(message: string): void {
    this.onError(message);
  }

  estimateMicroUsd(provider: string, card: RateCard): number {
    const lifetime = this.estimatedLifetimeMs;
    // The ledger requires a positive estimate; an unpriced provider
    // still takes a 1-micro hold so the pool gate applies uniformly.
    return Math.max(1, computeCostMicros(lifetime, provider, card));
  }

  liveCount(tenantId: string): number {
    let n = 0;
    for (const h of this.holds.values()) if (h.tenantId === tenantId) n++;
    for (const key of this.pending.keys()) if (key.startsWith(`${tenantId}\0`)) n++;
    return n;
  }
  getHold(key: string): LedgerHold | undefined {
    const hold = this.holds.get(key);
    return hold ? { ...hold } : undefined;
  }
  getHoldTtlMs(): number {
    return this.holdTtlMs;
  }
  /** Holds past the lifetime cap, whether or not settle has succeeded. */
  expiredHolds(): Array<{ key: string; tenantId: string }> {
    const expired: Array<{ key: string; tenantId: string }> = [];
    for (const hold of this.holds.values()) {
      if (this.now() - hold.startedAtMs >= this.maxLifetimeMs) {
        expired.push({ key: hold.key, tenantId: hold.tenantId });
      }
    }
    return expired;
  }

  async reserve(args: { key: string; uid: string; tenantId: string; provider: string; card: RateCard }): Promise<LedgerHold> {
    const existing = this.holds.get(args.key);
    if (existing) return { ...existing };
    const inflight = this.pending.get(args.key);
    if (inflight) return inflight;
    if (this.liveCount(args.tenantId) >= this.maxLivePerTenant) {
      throw new UsageLedgerError("allowance_exhausted", null,
        `tenant already has ${this.maxLivePerTenant} live sessions; stop one before starting another`);
    }
    // Register the pending reserve synchronously, before any await, so
    // concurrent creates for one tenant all count against the cap.
    const pendingKey = `${args.tenantId}\0${args.key}`;
    const promise = (async (): Promise<LedgerHold> => {
      const estimatedMicroUsd = this.estimateMicroUsd(args.provider, args.card);
      const result = await this.opts.client.reserve({
        uid: args.uid, estimatedMicroUsd, reservationId: `cac-${args.key}`,
        holdTtlMs: this.holdTtlMs, note: `cac ${args.provider}`,
      });
      const hold: LedgerHold = {
        key: args.key, uid: args.uid, tenantId: args.tenantId,
        reservationId: result.reservationId, periodKey: result.periodKey,
        estimatedMicroUsd: result.reservedMicroUsd, expiresAtMillis: result.expiresAtMillis,
        startedAtMs: this.now(), provider: args.provider, extensions: 0,
      };
      this.holds.set(args.key, hold);
      return { ...hold };
    })();
    this.pending.set(pendingKey, promise);
    this.pending.set(args.key, promise);
    try { return await promise; } finally {
      this.pending.delete(pendingKey);
      this.pending.delete(args.key);
    }
  }

  /** Heartbeat extension on activity: inside the last quarter of the
   * hold TTL, release the old hold first (freeing its allowance), then
   * take a fresh one. Concurrent callers for one key join the in-flight
   * extension. Returns true while a live hold remains. A failed release
   * keeps an unexpired hold; once the hold has expired, a failed release
   * is lost. A failed re-reserve drops the local hold only when it still
   * carries the reservation id that was released. */
  async extendOnActivity(key: string, card: RateCard): Promise<boolean> {
    const inflight = this.extending.get(key);
    if (inflight) return inflight;
    const promise = this.extendHold(key, card);
    this.extending.set(key, promise);
    try { return await promise; } finally { this.extending.delete(key); }
  }

  private async extendHold(key: string, card: RateCard): Promise<boolean> {
    const hold = this.holds.get(key);
    if (!hold) return false;
    if (this.now() < hold.expiresAtMillis - Math.floor(this.holdTtlMs / 4)) return true;
    const releasedId = hold.reservationId;
    try {
      await this.opts.client.release({ uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey });
    } catch {
      return this.now() < hold.expiresAtMillis;
    }
    try {
      const result = await this.opts.client.reserve({
        uid: hold.uid, estimatedMicroUsd: this.estimateMicroUsd(hold.provider, card),
        reservationId: `cac-${key}-x${hold.extensions + 1}`, holdTtlMs: this.holdTtlMs, note: `cac ${hold.provider}`,
      });
      const current = this.holds.get(key);
      if (!current || current.reservationId !== releasedId) {
        // The local hold was settled, released, or replaced while the
        // re-reserve was in flight. Free the new reservation so it
        // cannot leak server-side; a failed release leaves it to the
        // server TTL.
        try {
          await this.opts.client.release({ uid: hold.uid, reservationId: result.reservationId, periodKey: result.periodKey });
        } catch (err) {
          this.onError(`[cac] spend ledger orphaned hold release failed (session ${key}): ${errorMessage(err)}`);
        }
        return Boolean(this.holds.get(key));
      }
      current.reservationId = result.reservationId;
      current.periodKey = result.periodKey;
      current.estimatedMicroUsd = result.reservedMicroUsd;
      current.expiresAtMillis = result.expiresAtMillis;
      current.extensions++;
      return true;
    } catch {
      const current = this.holds.get(key);
      if (current && current.reservationId === releasedId) this.holds.delete(key);
      return false;
    }
  }

  /** Final accounting, settle form: charge the metered actual. Never
   * throws; returns false on failure and keeps the hold for the
   * sweeper. */
  async settle(key: string, actualMicroUsd: number, outcome: "completed" | "aborted"): Promise<boolean> {
    const hold = this.holds.get(key);
    if (!hold) return true;
    try {
      await this.opts.client.settle({
        uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey,
        outcome, actualMicroUsd,
      });
      this.holds.delete(key);
      return true;
    } catch { return false; }
  }

  /** Final accounting, release form: free the full hold. Same
   * never-throws, keep-for-sweeper contract as settle. */
  async release(key: string): Promise<boolean> {
    const hold = this.holds.get(key);
    if (!hold) return true;
    try {
      await this.opts.client.release({ uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey });
      this.holds.delete(key);
      return true;
    } catch { return false; }
  }

  /** Lifetime-cap sweeper: settle holds older than the cap at their
   * reserved estimate (aborted) and retry any failed final accounting.
   * Each settled row carries tenantId so the daemon can stop the VM. */
  async sweep(): Promise<{ settled: Array<{ key: string; tenantId: string }> }> {
    const settled: Array<{ key: string; tenantId: string }> = [];
    for (const hold of [...this.holds.values()]) {
      if (this.now() - hold.startedAtMs >= this.maxLifetimeMs) {
        const tenantId = hold.tenantId;
        if (await this.settle(hold.key, hold.estimatedMicroUsd, "aborted")) {
          settled.push({ key: hold.key, tenantId });
        }
      }
    }
    return { settled };
  }
}

/** Default-closed spend facade: break-glass skips the pool, an absent
 * gate denies tenant spend, and settle/release/sweep no-op only when
 * there is no configured ledger to account against. Settle/release
 * failures are reported through the gate's onError reporter. */
export class SpendLedger {
  constructor(private readonly gate: UsageLedgerGate | undefined) {}

  get configured(): boolean {
    return this.gate !== undefined;
  }

  getHoldTtlMs(): number {
    return this.gate?.getHoldTtlMs() ?? LEDGER_DEFAULTS.holdTtlMs;
  }

  skipsLedger(principal: Principal): boolean {
    return isOwnerBreakglass(principal);
  }

  async reserve(args: { key: string; principal: Principal; provider: string; card: RateCard }): Promise<void> {
    if (isOwnerBreakglass(args.principal)) return;
    if (!this.gate) throw new UsageLedgerError("unavailable", null);
    await this.gate.reserve({
      key: args.key, uid: args.principal.uid, tenantId: args.principal.tenantId,
      provider: args.provider, card: args.card,
    });
  }

  async assertLive(principal: Principal, key: string, card: RateCard): Promise<void> {
    if (isOwnerBreakglass(principal)) return;
    if (!this.gate) throw new UsageLedgerError("unavailable", null);
    if (!(await this.gate.extendOnActivity(key, card))) {
      throw new UsageLedgerError("allowance_exhausted", null);
    }
  }

  async extendHold(key: string, card: RateCard): Promise<boolean> {
    if (!this.gate) return false;
    return this.gate.extendOnActivity(key, card);
  }

  settle(key: string, actualMicroUsd: number, outcome: "completed" | "aborted"): void {
    const gate = this.gate;
    if (!gate) return;
    this.reportFireAndForget(key, "settle", () => gate.settle(key, actualMicroUsd, outcome));
  }

  release(key: string): void {
    const gate = this.gate;
    if (!gate) return;
    this.reportFireAndForget(key, "release", () => gate.release(key));
  }

  private reportFireAndForget(key: string, verb: "settle" | "release", action: () => Promise<boolean>): void {
    void action()
      .then((ok) => {
        if (!ok) this.gate?.reportError(`[cac] spend ledger ${verb} failed (session ${key}): hold kept for sweeper`);
      })
      .catch((err: unknown) => {
        this.gate?.reportError(`[cac] spend ledger ${verb} failed (session ${key}): ${errorMessage(err)}`);
      });
  }

  expiredHolds(): Array<{ key: string; tenantId: string }> {
    return this.gate?.expiredHolds() ?? [];
  }

  async sweep(): Promise<{ settled: Array<{ key: string; tenantId: string }> }> {
    return this.gate ? this.gate.sweep() : { settled: [] };
  }
}
