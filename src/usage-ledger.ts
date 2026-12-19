// Usage ledger client (ENC-811): CAC side of the ENC-741 shared pool.
// The ledger lives in Enclave Firebase; CAC keeps no second copy. Wire
// contract (functions/src/inference/usageLedgerApi.ts, verified on
// Enclave main): one POST endpoint, JSON body {action, uid, ...},
// action in reserve|settle|release|getUsage, Authorization: Bearer
// <Google OIDC ID token> for the pinned caller service account with the
// function URL as audience. Every failure is fail-closed: callers deny
// the spend with a plain reason. A 401 (caller/audience config unset on
// the server, the ENC-1040 live state) is a denial, never a retry loop.

import { CachedTokenSource, exchangeServiceAccountJwt, signServiceAccountJwt } from "./service-account-token.js";
import { computeCostMicros, type RateCard } from "./metering.js";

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
  expiresAtMillis: number; alreadyReserved: boolean; remainingMicroUsd: number | null;
}

export interface UsageLedgerClient {
  reserve(args: { uid: string; estimatedMicroUsd: number; reservationId: string; holdTtlMs?: number; note?: string }): Promise<ReserveResult>;
  settle(args: { uid: string; reservationId: string; periodKey?: string; outcome: "completed" | "aborted"; actualMicroUsd?: number }): Promise<void>;
  release(args: { uid: string; reservationId: string; periodKey?: string }): Promise<void>;
  getUsage(args: { uid: string; periodKey?: string }): Promise<{ remainingMicroUsd: number | null }>;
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
      alreadyReserved: r.alreadyReserved === true,
      remainingMicroUsd: typeof r.remainingMicroUsd === "number" ? r.remainingMicroUsd : null,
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
  async getUsage(args: { uid: string; periodKey?: string }): Promise<{ remainingMicroUsd: number | null }> {
    const r = await this.call({ action: "getUsage", uid: args.uid, ...(args.periodKey ? { periodKey: args.periodKey } : {}) });
    return { remainingMicroUsd: typeof r.remainingMicroUsd === "number" ? r.remainingMicroUsd : null };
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
  private readonly now: () => number;
  private readonly maxLivePerTenant: number;
  private readonly maxLifetimeMs: number;
  private readonly estimatedLifetimeMs: number;
  private readonly holdTtlMs: number;
  constructor(private opts: UsageLedgerGateOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.maxLivePerTenant = opts.maxLivePerTenant ?? LEDGER_DEFAULTS.maxLivePerTenant;
    this.maxLifetimeMs = opts.maxLifetimeMs ?? LEDGER_DEFAULTS.maxLifetimeMs;
    this.estimatedLifetimeMs = opts.estimatedLifetimeMs ?? LEDGER_DEFAULTS.estimatedLifetimeMs;
    this.holdTtlMs = opts.holdTtlMs ?? LEDGER_DEFAULTS.holdTtlMs;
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
   * take a fresh one. A failed release keeps the old hold tracked; a
   * failed re-reserve drops the local hold, because the server hold is
   * already released, and the sweeper has nothing left to leak. */
  async extendOnActivity(key: string, card: RateCard): Promise<boolean> {
    const hold = this.holds.get(key);
    if (!hold) return false;
    if (this.now() < hold.expiresAtMillis - Math.floor(this.holdTtlMs / 4)) return false;
    try {
      await this.opts.client.release({ uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey });
    } catch { return false; }
    try {
      const result = await this.opts.client.reserve({
        uid: hold.uid, estimatedMicroUsd: this.estimateMicroUsd(hold.provider, card),
        reservationId: `cac-${key}-x${hold.extensions + 1}`, holdTtlMs: this.holdTtlMs, note: `cac ${hold.provider}`,
      });
      hold.reservationId = result.reservationId;
      hold.periodKey = result.periodKey;
      hold.estimatedMicroUsd = result.reservedMicroUsd;
      hold.expiresAtMillis = result.expiresAtMillis;
      hold.extensions++;
      return true;
    } catch {
      this.holds.delete(key);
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
   * reserved estimate (aborted) and retry any failed final accounting. */
  async sweep(): Promise<{ settled: string[] }> {
    const settled: string[] = [];
    for (const hold of [...this.holds.values()]) {
      if (this.now() - hold.startedAtMs >= this.maxLifetimeMs) {
        if (await this.settle(hold.key, hold.estimatedMicroUsd, "aborted")) settled.push(hold.key);
      }
    }
    return { settled };
  }
}
