// Firebase ID-token verification and tenant principal resolution.
//
// Zero runtime dependencies: verification uses only node:crypto against
// Google's public JWKS for Firebase Auth
// (https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com).
// No firebase-admin SDK, by recorded decision on ENC-800.
//
// Credential domain note: a verified Firebase ID token proves a Firebase
// uid for the configured project. It is a tenant credential for the
// dashboard surface (and, later, per-user MCP tokens under ENC-803). It
// never unlocks the wake feed, the vault endpoints, or /mcp in this
// change, and the legacy dashboard/MCP passwords never become tenant
// credentials. Rejection messages carry a stable machine-readable reason
// only, never token material.

import { constants, createPublicKey, createVerify } from "node:crypto";

/** Minimal JWK shape this verifier consumes (RSA public keys from the JWKS). */
export interface FirebaseJwk {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  [key: string]: string | undefined;
}

type JwkKeyInput = Extract<Parameters<typeof createPublicKey>[0], { format: "jwk" }>["key"];

export type FirebaseAuthErrorReason =
  | "malformed"
  | "bad-alg"
  | "missing-kid"
  | "unknown-kid"
  | "bad-signature"
  | "wrong-issuer"
  | "wrong-audience"
  | "expired"
  | "not-yet-valid"
  | "missing-subject"
  | "jwks-unavailable";

export class FirebaseAuthError extends Error {
  readonly reason: FirebaseAuthErrorReason;

  constructor(reason: FirebaseAuthErrorReason) {
    super(`firebase token rejected (${reason})`);
    this.name = "FirebaseAuthError";
    this.reason = reason;
  }
}

/** Typed subset of a verified Firebase ID-token payload; the full payload stays reachable by index. */
export interface FirebaseClaims {
  sub: string;
  iss: string;
  aud: string;
  exp: number;
  iat: number;
  auth_time?: number;
  email?: string;
  email_verified?: boolean;
  [key: string]: unknown;
}

/**
 * Who a request is acting as.
 *
 * - "tenant" principals come only from verified Firebase claims, and the
 *   tenant id is the verified uid.
 * - "owner-breakglass" principals come only from legacy credential success
 *   (dashboard password, dashboard legacy token, MCP bearer) or the stdio
 *   local transport. Break-glass means the operator's own path, kept alive
 *   while tenant auth rolls out; it bypasses the tenant spend gate by
 *   design (see entitlement.ts).
 */
export type Principal =
  | { kind: "tenant"; tenantId: string; uid: string }
  | { kind: "owner-breakglass"; tenantId: string };

/** The only place a tenant principal is built: from verified Firebase claims. */
export function principalFromFirebaseClaims(claims: FirebaseClaims): Principal {
  return { kind: "tenant", tenantId: claims.sub, uid: claims.sub };
}

/**
 * Break-glass construction site. Call this only after legacy credential
 * success (dashboard password, dashboard legacy token, MCP bearer) or at
 * the stdio local transport boundary, and label each call site as
 * break-glass.
 */
export function ownerBreakglassPrincipal(tenantId: string): Principal {
  return { kind: "owner-breakglass", tenantId };
}

export interface JwksFetchResult {
  keys: FirebaseJwk[];
  maxAgeSec?: number;
}

export interface FirebaseVerifierOptions {
  /** Firebase project id; the expected audience and issuer suffix. Required. */
  projectId: string;
  /** JWKS source override for tests. Defaults to Google's securetoken JWKS with a short timeout. */
  fetchJwks?: () => Promise<JwksFetchResult>;
  /** Clock override in epoch ms, for tests. */
  now?: () => number;
}

/** Minimal verifier surface the dashboard depends on. */
export interface FirebaseIdTokenVerifierLike {
  verify(token: string): Promise<FirebaseClaims>;
}

const GOOGLE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const JWKS_CACHE_CAP_SEC = 3600;
const JWKS_CACHE_FLOOR_SEC = 60;
const JWKS_MIN_REFRESH_INTERVAL_MS = 60_000;
/** Small future-skew allowance for issuer-clock claims (iat, nbf) only. Never applied to exp. */
const FUTURE_SKEW_MS = 60_000;

function clampCacheSec(maxAgeSec: number | undefined): number {
  if (maxAgeSec === undefined || !Number.isFinite(maxAgeSec)) return JWKS_CACHE_CAP_SEC;
  return Math.min(JWKS_CACHE_CAP_SEC, Math.max(JWKS_CACHE_FLOOR_SEC, Math.floor(maxAgeSec)));
}

/** True when the value has the three-part dotted shape of a JWT. Shape only; says nothing about validity. */
export function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

function decodeBase64UrlStrict(part: string): Buffer {
  if (!BASE64URL_RE.test(part)) throw new FirebaseAuthError("malformed");
  const unpadded = part.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) throw new FirebaseAuthError("malformed");
  const buf = Buffer.from(unpadded, "base64url");
  // Reject non-canonical encodings that Node would otherwise tolerate.
  if (buf.toString("base64url") !== unpadded) throw new FirebaseAuthError("malformed");
  return buf;
}

function parseJsonObject(buf: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new FirebaseAuthError("malformed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new FirebaseAuthError("malformed");
  }
  return parsed as Record<string, unknown>;
}

async function fetchGoogleJwks(): Promise<JwksFetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetch(GOOGLE_JWKS_URL, { signal: controller.signal });
    if (!res.ok) throw new Error("jwks http status");
    const body = (await res.json()) as { keys?: unknown };
    if (!Array.isArray(body.keys)) throw new Error("jwks shape");
    const cacheControl = res.headers.get("cache-control") ?? "";
    const match = /max-age=(\d+)/.exec(cacheControl);
    return {
      keys: body.keys as FirebaseJwk[],
      maxAgeSec: match ? Number.parseInt(match[1], 10) : undefined,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stateful verifier: caches JWKS keys by kid, honors the JWKS max-age
 * (capped at 1h, floored at 60s), and refreshes on an unknown kid before
 * failing — subject to a minimum refresh interval. A refresh may start
 * only when the cache is empty or expired, or at least
 * JWKS_MIN_REFRESH_INTERVAL_MS has elapsed since the last refresh
 * attempt (success or failure; concurrent fetches still share one
 * inflight fetch). Otherwise an unknown kid rejects immediately without
 * fetching, so unauthenticated unknown-kid tokens cannot hammer Google's
 * JWKS endpoint. Tradeoff: a newly rotated kid may wait up to the
 * interval before it is picked up while the cache is still fresh; an
 * expired cache always refreshes. Reuse one instance per process (the
 * dashboard does) so the cache survives across requests.
 */
export class FirebaseIdTokenVerifier implements FirebaseIdTokenVerifierLike {
  private readonly projectId: string;
  private readonly fetchJwks: () => Promise<JwksFetchResult>;
  private readonly now: () => number;
  private keysByKid = new Map<string, FirebaseJwk>();
  private cacheExpiresAt = 0;
  private lastRefreshAttemptAt: number | null = null;
  private inflight: Promise<void> | null = null;

  constructor(opts: FirebaseVerifierOptions) {
    if (!opts.projectId) throw new Error("firebase verifier requires a projectId");
    this.projectId = opts.projectId;
    this.fetchJwks = opts.fetchJwks ?? fetchGoogleJwks;
    this.now = opts.now ?? (() => Date.now());
  }

  private async refreshJwks(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.lastRefreshAttemptAt = this.now();
    this.inflight = (async () => {
      try {
        const { keys, maxAgeSec } = await this.fetchJwks();
        if (!Array.isArray(keys)) throw new Error("jwks shape");
        const next = new Map<string, FirebaseJwk>();
        for (const key of keys) {
          if (key && typeof key.kid === "string" && key.kid !== "") next.set(key.kid, key);
        }
        this.keysByKid = next;
        this.cacheExpiresAt = this.now() + clampCacheSec(maxAgeSec) * 1000;
      } catch (err) {
        if (err instanceof FirebaseAuthError) throw err;
        throw new FirebaseAuthError("jwks-unavailable");
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private async keyForKid(kid: string): Promise<FirebaseJwk> {
    const cached = this.keysByKid.get(kid);
    const now = this.now();
    if (cached && this.cacheExpiresAt > now) return cached;
    const cacheEmptyOrExpired = this.cacheExpiresAt <= now;
    const intervalElapsed =
      this.lastRefreshAttemptAt === null ||
      now - this.lastRefreshAttemptAt >= JWKS_MIN_REFRESH_INTERVAL_MS;
    // Rate-limit refreshes on unknown kid while the cache is fresh:
    // reject without fetching unless an inflight refresh can be shared.
    if (!cacheEmptyOrExpired && !intervalElapsed && this.inflight === null) {
      throw new FirebaseAuthError("unknown-kid");
    }
    // Cold cache, expired cache, or unknown kid after the interval: refresh once, then fail.
    await this.refreshJwks();
    const key = this.keysByKid.get(kid);
    if (!key) throw new FirebaseAuthError("unknown-kid");
    return key;
  }

  async verify(token: string): Promise<FirebaseClaims> {
    if (typeof token !== "string") throw new FirebaseAuthError("malformed");
    const parts = token.split(".");
    if (parts.length !== 3) throw new FirebaseAuthError("malformed");
    const [headerPart, payloadPart, signaturePart] = parts;
    const header = parseJsonObject(decodeBase64UrlStrict(headerPart));

    // Algorithm first, before any key work or payload trust: RS256 only.
    // This rejects "none" (including its empty signature part) and
    // symmetric confusion (HS256) without touching keys.
    if (header.alg !== "RS256") throw new FirebaseAuthError("bad-alg");
    const kid = header.kid;
    if (typeof kid !== "string" || kid === "") throw new FirebaseAuthError("missing-kid");

    if (payloadPart.length === 0 || signaturePart.length === 0) {
      throw new FirebaseAuthError("malformed");
    }
    const payload = parseJsonObject(decodeBase64UrlStrict(payloadPart));
    const signature = decodeBase64UrlStrict(signaturePart);

    const jwk = await this.keyForKid(kid);
    let publicKey;
    try {
      publicKey = createPublicKey({ key: jwk as unknown as JwkKeyInput, format: "jwk" });
    } catch {
      throw new FirebaseAuthError("jwks-unavailable");
    }
    let signatureOk = false;
    try {
      const verify = createVerify("RSA-SHA256");
      verify.update(`${headerPart}.${payloadPart}`, "ascii");
      verify.end();
      signatureOk = verify.verify(
        { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
        signature,
      );
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) throw new FirebaseAuthError("bad-signature");

    const nowMs = this.now();
    if (payload.iss !== `https://securetoken.google.com/${this.projectId}`) {
      throw new FirebaseAuthError("wrong-issuer");
    }
    if (payload.aud !== this.projectId) throw new FirebaseAuthError("wrong-audience");

    const exp = payload.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) {
      throw new FirebaseAuthError("malformed");
    }
    // Strict expiry with no clock-skew allowance.
    if (exp * 1000 <= nowMs) throw new FirebaseAuthError("expired");

    const iat = payload.iat;
    if (typeof iat !== "number" || !Number.isFinite(iat)) {
      throw new FirebaseAuthError("malformed");
    }
    if (iat * 1000 > nowMs + FUTURE_SKEW_MS) throw new FirebaseAuthError("not-yet-valid");

    if (payload.nbf !== undefined) {
      const nbf = payload.nbf;
      if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
        throw new FirebaseAuthError("malformed");
      }
      if (nbf * 1000 > nowMs + FUTURE_SKEW_MS) throw new FirebaseAuthError("not-yet-valid");
    }

    const sub = payload.sub;
    if (typeof sub !== "string" || sub === "" || sub.length > 128) {
      throw new FirebaseAuthError("missing-subject");
    }

    return payload as unknown as FirebaseClaims;
  }

  /** Verify a token and resolve the tenant principal from its claims. */
  async verifyToPrincipal(token: string): Promise<Principal> {
    return principalFromFirebaseClaims(await this.verify(token));
  }
}

/**
 * One-shot verification against a fresh verifier (no cross-call cache).
 * Long-lived callers should keep a FirebaseIdTokenVerifier instance.
 */
export async function verifyFirebaseIdToken(
  token: string,
  opts: FirebaseVerifierOptions,
): Promise<FirebaseClaims> {
  return new FirebaseIdTokenVerifier(opts).verify(token);
}
