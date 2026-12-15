// Entitlement gate: the daemon-side client for tenant authorization.
//
// Contract with the Enclave functions endpoint (implemented on the
// Enclave side later, not in this repo):
//
//   POST {url}
//   Content-Type: application/json
//   Authorization: Bearer <token>          (only when a token is configured)
//   Body: {"uid": "...", "tenantId": "..."}
//
//   200 {"entitled": true|false}   definitive answer
//   404                            not entitled (unknown user)
//   anything else, a timeout, a network error, or a malformed body:
//   UNAVAILABLE
//
// Until CAC_ENTITLEMENT_URL is set (the Enclave endpoint has shipped),
// tenant principals are denied at session.create (fail closed, reason
// "unavailable"). Owner break-glass principals are unaffected: the
// operator path must keep working while tenant spend is closed, and the
// operator funds the compute personally, so the spend gate does not
// apply to it by design.
//
// Cache rule: only definitive answers (entitled, not-entitled) are
// cached, per uid + tenantId, for the configured TTL. "Unavailable" is
// never cached as entitled; it denies now and retries on the next call.
// Override uids (operator allowlist) are consulted before the client and
// the cache and never expire.

import type { Principal } from "./firebase-auth.js";

export type EntitlementResult = "entitled" | "not-entitled" | "unavailable";

export interface EntitlementClient {
  check(uid: string, tenantId: string): Promise<EntitlementResult>;
}

export type EntitlementDeniedReason = "not-entitled" | "unavailable";

export class EntitlementDeniedError extends Error {
  readonly reason: EntitlementDeniedReason;

  constructor(reason: EntitlementDeniedReason, detail?: string) {
    super(
      reason === "not-entitled"
        ? "tenant is not entitled to start sessions"
        : detail
          ? `entitlement check unavailable (${detail})`
          : "entitlement check unavailable",
    );
    this.name = "EntitlementDeniedError";
    this.reason = reason;
  }
}

export interface HttpEntitlementClientOptions {
  /** Shared secret sent as a Bearer value when set. Never logged. */
  token?: string;
  /** Abort timeout in ms. Defaults to 2000. */
  timeoutMs?: number;
  /** Fetch override for tests. */
  fetchFn?: typeof fetch;
}

export class HttpEntitlementClient implements EntitlementClient {
  private readonly url: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(baseUrl: string, opts: HttpEntitlementClientOptions = {}) {
    this.url = baseUrl.replace(/\/+$/, "");
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? 2000;
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async check(uid: string, tenantId: string): Promise<EntitlementResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify({ uid, tenantId }),
        signal: controller.signal,
      });
      if (res.status === 404) return "not-entitled";
      if (res.status !== 200) return "unavailable";
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        return "unavailable";
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) return "unavailable";
      const entitled = (body as { entitled?: unknown }).entitled;
      if (entitled === true) return "entitled";
      if (entitled === false) return "not-entitled";
      return "unavailable";
    } catch {
      return "unavailable";
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface EntitlementGateOptions {
  /**
   * Entitlement client, or undefined when no entitlement URL is
   * configured. With no client, tenant principals deny (fail closed)
   * with reason "unavailable"; break-glass and override uids still pass.
   */
  client?: EntitlementClient;
  /** Operator override uids: always entitled, consulted before client and cache. */
  overrideUids?: string[];
  /** Definitive-answer cache TTL in ms. Defaults to 60000. */
  cacheTtlMs?: number;
  /** Clock override in epoch ms, for tests. */
  now?: () => number;
}

interface CacheEntry {
  result: "entitled" | "not-entitled";
  expiresAt: number;
}

export class EntitlementGate {
  private readonly client?: EntitlementClient;
  private readonly overrideUids: ReadonlySet<string>;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(opts: EntitlementGateOptions = {}) {
    this.client = opts.client;
    this.overrideUids = new Set(opts.overrideUids ?? []);
    this.cacheTtlMs = opts.cacheTtlMs ?? 60_000;
    this.now = opts.now ?? (() => Date.now());
  }

  /**
   * Throws EntitlementDeniedError unless the principal may spend:
   * owner-breakglass (operator path, bypasses the spend gate by design),
   * an override uid, or a definitive entitled answer (live or cached).
   */
  async assertEntitled(principal: Principal): Promise<void> {
    if (principal.kind === "owner-breakglass") return;
    const { uid, tenantId } = principal;
    if (this.overrideUids.has(uid)) return;
    if (!this.client) {
      throw new EntitlementDeniedError("unavailable", "not configured");
    }

    const cacheKey = `${tenantId}\0${uid}`;
    const nowMs = this.now();
    const cached = this.cache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > nowMs) {
        if (cached.result === "entitled") return;
        throw new EntitlementDeniedError("not-entitled");
      }
      this.cache.delete(cacheKey);
    }

    let result: EntitlementResult;
    try {
      result = await this.client.check(uid, tenantId);
    } catch {
      // A throwing client is an unavailable client: deny now, retry next call.
      throw new EntitlementDeniedError("unavailable");
    }

    if (result === "entitled") {
      this.cache.set(cacheKey, { result, expiresAt: this.now() + this.cacheTtlMs });
      return;
    }
    if (result === "not-entitled") {
      this.cache.set(cacheKey, { result, expiresAt: this.now() + this.cacheTtlMs });
      throw new EntitlementDeniedError("not-entitled");
    }
    // Unavailable is never cached: deny now, retry on the next call.
    throw new EntitlementDeniedError("unavailable");
  }
}
