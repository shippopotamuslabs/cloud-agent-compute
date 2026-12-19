// Usage ledger client (ENC-811): CAC side of the ENC-741 shared pool.
// The ledger lives in Enclave Firebase; CAC keeps no second copy. Wire
// contract (functions/src/inference/usageLedgerApi.ts, verified on
// Enclave main): one POST endpoint, JSON body {action, uid, ...},
// action in reserve|settle|release|getUsage, Authorization: Bearer
// <Google OIDC ID token> for the pinned caller service account with the
// function URL as audience. Every failure is fail-closed: callers deny
// the spend with a plain reason. A 401 (caller/audience config unset on
// the server, the ENC-1040 live state) is a denial, never a retry loop.

import { constants, createSign } from "node:crypto";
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

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}
function normalizePem(pem: string): string {
  return pem.includes("\\n") ? pem.replace(/\\n/g, "\n") : pem;
}

/** Mints Google OIDC ID tokens for one service account via the
 * jwt-bearer grant with a target_audience claim (the ledger URL). */
export class ServiceAccountIdTokenProvider {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<string> | null = null;
  constructor(private opts: {
    clientEmail: string; privateKeyPem: string; audience: string;
    tokenUrl?: string; fetchFn?: typeof fetch; now?: () => number;
  }) {}
  async getToken(): Promise<string> {
    const now = (this.opts.now ?? Date.now)();
    if (this.cached && this.cached.expiresAt > now) return this.cached.token;
    if (!this.inflight) {
      this.inflight = this.mint().finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }
  private async mint(): Promise<string> {
    const nowSec = Math.floor((this.opts.now ?? Date.now)() / 1000);
    const tokenUrl = this.opts.tokenUrl ?? "https://oauth2.googleapis.com/token";
    const header = base64urlJson({ alg: "RS256", typ: "JWT" });
    const payload = base64urlJson({
      iss: this.opts.clientEmail, sub: this.opts.clientEmail, aud: tokenUrl,
      iat: nowSec, exp: nowSec + 3600, target_audience: this.opts.audience,
    });
    const data = `${header}.${payload}`;
    const signature = createSign("RSA-SHA256").update(data)
      .sign({ key: normalizePem(this.opts.privateKeyPem), padding: constants.RSA_PKCS1_PADDING })
      .toString("base64url");
    const fetchFn = this.opts.fetchFn ?? fetch;
    let res: Response;
    try {
      res = await fetchFn(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${data}.${signature}` }).toString(),
      });
    } catch { throw new UsageLedgerError("unavailable", null); }
    if (res.status !== 200) throw new UsageLedgerError("unavailable", res.status);
    const body = (await res.json().catch(() => null)) as { id_token?: unknown } | null;
    if (!body || typeof body.id_token !== "string" || body.id_token === "") {
      throw new UsageLedgerError("unavailable", res.status);
    }
    this.cached = { token: body.id_token, expiresAt: (this.opts.now ?? Date.now)() + 50 * 60_000 };
    return body.id_token;
  }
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

export interface LedgerHold {
  key: string; uid: string; tenantId: string; reservationId: string;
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
  private readonly now: () => number;
  constructor(private opts: UsageLedgerGateOptions) { this.now = opts.now ?? (() => Date.now()); }

  estimateMicroUsd(provider: string, card: RateCard): number {
    const lifetime = this.opts.estimatedLifetimeMs ?? 3_600_000;
    // The ledger requires a positive estimate; an unpriced provider
    // still takes a 1-micro hold so the pool gate applies uniformly.
    return Math.max(1, computeCostMicros(lifetime, provider, card));
  }

  liveCount(tenantId: string): number {
    let n = 0;
    for (const h of this.holds.values()) if (h.tenantId === tenantId) n++;
    return n;
  }
  getHold(key: string): LedgerHold | undefined { return this.holds.get(key); }

  async reserve(args: { key: string; uid: string; tenantId: string; provider: string; card: RateCard }): Promise<LedgerHold> {
    const cap = this.opts.maxLivePerTenant ?? 3;
    if (this.liveCount(args.tenantId) >= cap) {
      throw new UsageLedgerError("allowance_exhausted", null,
        `tenant already has ${cap} live sessions; stop one before starting another`);
    }
    if (this.holds.has(args.key)) return this.holds.get(args.key)!;
    const estimatedMicroUsd = this.estimateMicroUsd(args.provider, args.card);
    const reservationId = `cac-${args.key}`;
    const result = await this.opts.client.reserve({
      uid: args.uid, estimatedMicroUsd, reservationId,
      holdTtlMs: this.opts.holdTtlMs ?? 1_200_000, note: `cac ${args.provider}`,
    });
    const hold: LedgerHold = {
      key: args.key, uid: args.uid, tenantId: args.tenantId,
      reservationId: result.reservationId, periodKey: result.periodKey,
      estimatedMicroUsd: result.reservedMicroUsd, expiresAtMillis: result.expiresAtMillis,
      startedAtMs: this.now(), provider: args.provider, extensions: 0,
    };
    this.holds.set(args.key, hold);
    return hold;
  }

  /** Heartbeat extension on activity: inside the last quarter of the
   * hold TTL, release the expiring hold and take a fresh one. A failed
   * extension keeps the old hold tracked; the sweeper settles it. */
  async extendOnActivity(key: string, card: RateCard): Promise<boolean> {
    const hold = this.holds.get(key);
    if (!hold) return false;
    const ttl = this.opts.holdTtlMs ?? 1_200_000;
    if (this.now() < hold.expiresAtMillis - Math.floor(ttl / 4)) return false;
    const nextId = `cac-${key}-x${hold.extensions + 1}`;
    try {
      const result = await this.opts.client.reserve({
        uid: hold.uid, estimatedMicroUsd: this.estimateMicroUsd(hold.provider, card),
        reservationId: nextId, holdTtlMs: ttl, note: `cac ${hold.provider}`,
      });
      await this.opts.client.release({ uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey }).catch(() => undefined);
      hold.reservationId = result.reservationId;
      hold.periodKey = result.periodKey;
      hold.estimatedMicroUsd = result.reservedMicroUsd;
      hold.expiresAtMillis = result.expiresAtMillis;
      hold.extensions++;
      return true;
    } catch { return false; }
  }

  /** Final accounting: settle at the metered actual when known, else
   * release the hold in full. Never throws; returns false on failure
   * and keeps the hold for the sweeper. */
  async settleOrRelease(key: string, actualMicroUsd: number | null, outcome: "completed" | "aborted"): Promise<boolean> {
    const hold = this.holds.get(key);
    if (!hold) return true;
    try {
      if (actualMicroUsd !== null) {
        await this.opts.client.settle({
          uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey,
          outcome, actualMicroUsd,
        });
      } else {
        await this.opts.client.release({ uid: hold.uid, reservationId: hold.reservationId, periodKey: hold.periodKey });
      }
      this.holds.delete(key);
      return true;
    } catch { return false; }
  }

  /** Lifetime-cap sweeper: settle holds older than the cap at their
   * reserved estimate (aborted) and retry any failed final accounting. */
  async sweep(): Promise<{ settled: string[] }> {
    const cap = this.opts.maxLifetimeMs ?? 4 * 3_600_000;
    const settled: string[] = [];
    for (const hold of [...this.holds.values()]) {
      if (this.now() - hold.startedAtMs >= cap) {
        if (await this.settleOrRelease(hold.key, hold.estimatedMicroUsd, "aborted")) settled.push(hold.key);
      }
    }
    return { settled };
  }
}
