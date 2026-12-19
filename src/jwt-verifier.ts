// Shared RS256 ID-token verification against a remote JWKS
// (ENC-1045). One implementation of the discipline every Google-issued
// token in this daemon is held to: RS256 only, strict canonical
// base64url, signature before any payload trust, strict expiry with
// no skew allowance, a small future-skew allowance for issuer-clock
// claims (iat, and nbf where the issuer profile carries it), and a
// JWKS cache that refreshes on an unknown kid subject to a minimum
// refresh interval so unauthenticated tokens cannot hammer the
// upstream endpoint.
//
// Adapters (firebase-auth.ts for Firebase ID tokens, google-oidc.ts
// for Google OIDC ID tokens) configure the core with their JWKS
// source, issuer rule, audience, subject-length limit, and error
// factory, and keep their own public classes, error types, and
// reason strings. Reasons cross this module as plain strings; the
// factory turns them into the adapter's typed error.

import { constants, createPublicKey, createVerify } from "node:crypto";

/** Minimal JWK shape the verifier consumes (RSA public keys from a JWKS). */
export interface JwkLike {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
  n?: string;
  e?: string;
  [key: string]: string | undefined;
}

export interface JwksFetchResultLike {
  keys: JwkLike[];
  maxAgeSec?: number;
}

export type JwtVerifyReason =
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

export interface Rs256JwksVerifierOptions {
  /** JWKS source; the adapter supplies its issuer's endpoint (or a test stub). */
  fetchJwks: () => Promise<JwksFetchResultLike>;
  /** Expected aud claim, compared by strict equality. */
  expectedAudience: string;
  /** Issuer rule over the raw iss claim. */
  issuerMatches: (iss: unknown) => boolean;
  /** Maximum accepted sub length for the issuer profile. */
  maxSubjectLength: number;
  /** Whether an nbf claim, when present, is honored (Firebase profile: yes). */
  checkNbf?: boolean;
  /** Builds the adapter's typed error for a rejection reason. */
  makeError: (reason: JwtVerifyReason) => Error;
  /** Clock override in epoch ms, for tests. */
  now?: () => number;
}

const JWKS_CACHE_CAP_SEC = 3600;
const JWKS_CACHE_FLOOR_SEC = 60;
const JWKS_MIN_REFRESH_INTERVAL_MS = 60_000;
/** Small future-skew allowance for issuer-clock claims (iat, nbf) only. Never applied to exp. */
const FUTURE_SKEW_MS = 60_000;

function clampCacheSec(maxAgeSec: number | undefined): number {
  if (maxAgeSec === undefined || !Number.isFinite(maxAgeSec)) return JWKS_CACHE_CAP_SEC;
  return Math.min(JWKS_CACHE_CAP_SEC, Math.max(JWKS_CACHE_FLOOR_SEC, Math.floor(maxAgeSec)));
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

type JwkKeyInput = Extract<Parameters<typeof createPublicKey>[0], { format: "jwk" }>["key"];

/**
 * Stateful verifier core: caches JWKS keys by kid, honors the JWKS
 * max-age (capped at 1h, floored at 60s), and refreshes on an unknown
 * kid before failing, subject to the minimum refresh interval. A
 * refresh may start only when the cache is empty or expired, or at
 * least JWKS_MIN_REFRESH_INTERVAL_MS has elapsed since the last
 * refresh attempt (success or failure; concurrent fetches still share
 * one inflight fetch). Otherwise an unknown kid rejects immediately
 * without fetching. Tradeoff: a newly rotated kid may wait up to the
 * interval before it is picked up while the cache is still fresh; an
 * expired cache always refreshes. One core per adapter instance, and
 * one adapter instance per process, so the cache survives across
 * requests.
 */
export class Rs256JwksVerifier {
  private readonly fetchJwks: () => Promise<JwksFetchResultLike>;
  private readonly expectedAudience: string;
  private readonly issuerMatches: (iss: unknown) => boolean;
  private readonly maxSubjectLength: number;
  private readonly checkNbf: boolean;
  private readonly makeError: (reason: JwtVerifyReason) => Error;
  private readonly now: () => number;
  private keysByKid = new Map<string, JwkLike>();
  private cacheExpiresAt = 0;
  private lastRefreshAttemptAt: number | null = null;
  private inflight: Promise<void> | null = null;

  constructor(opts: Rs256JwksVerifierOptions) {
    this.fetchJwks = opts.fetchJwks;
    this.expectedAudience = opts.expectedAudience;
    this.issuerMatches = opts.issuerMatches;
    this.maxSubjectLength = opts.maxSubjectLength;
    this.checkNbf = opts.checkNbf ?? false;
    this.makeError = opts.makeError;
    this.now = opts.now ?? (() => Date.now());
  }

  private decodeBase64UrlStrict(part: string): Buffer {
    if (!BASE64URL_RE.test(part)) throw this.makeError("malformed");
    const unpadded = part.replace(/=+$/, "");
    if (unpadded.length % 4 === 1) throw this.makeError("malformed");
    const buf = Buffer.from(unpadded, "base64url");
    // Reject non-canonical encodings that Node would otherwise tolerate.
    if (buf.toString("base64url") !== unpadded) throw this.makeError("malformed");
    return buf;
  }

  private parseJsonObject(buf: Buffer): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString("utf8"));
    } catch {
      throw this.makeError("malformed");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw this.makeError("malformed");
    }
    return parsed as Record<string, unknown>;
  }

  private async refreshJwks(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.lastRefreshAttemptAt = this.now();
    this.inflight = (async () => {
      try {
        const { keys, maxAgeSec } = await this.fetchJwks();
        if (!Array.isArray(keys)) throw new Error("jwks shape");
        const next = new Map<string, JwkLike>();
        for (const key of keys) {
          if (key && typeof key.kid === "string" && key.kid !== "") next.set(key.kid, key);
        }
        this.keysByKid = next;
        this.cacheExpiresAt = this.now() + clampCacheSec(maxAgeSec) * 1000;
      } catch {
        // Fetchers throw plain errors; the adapter's typed
        // jwks-unavailable is the only shape that leaves this module.
        throw this.makeError("jwks-unavailable");
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private async keyForKid(kid: string): Promise<JwkLike> {
    const cached = this.keysByKid.get(kid);
    const now = this.now();
    if (cached && this.cacheExpiresAt > now) return cached;
    const cacheEmptyOrExpired = this.cacheExpiresAt <= now;
    const intervalElapsed =
      this.lastRefreshAttemptAt === null || now - this.lastRefreshAttemptAt >= JWKS_MIN_REFRESH_INTERVAL_MS;
    // Rate-limit refreshes on unknown kid while the cache is fresh:
    // reject without fetching unless an inflight refresh can be shared.
    if (!cacheEmptyOrExpired && !intervalElapsed && this.inflight === null) {
      throw this.makeError("unknown-kid");
    }
    // Cold cache, expired cache, or unknown kid after the interval: refresh once, then fail.
    await this.refreshJwks();
    const key = this.keysByKid.get(kid);
    if (!key) throw this.makeError("unknown-kid");
    return key;
  }

  /** Verify a token end to end; resolves with the payload record on success. */
  async verify(token: string): Promise<Record<string, unknown>> {
    if (typeof token !== "string") throw this.makeError("malformed");
    const parts = token.split(".");
    if (parts.length !== 3) throw this.makeError("malformed");
    const [headerPart, payloadPart, signaturePart] = parts;
    const header = this.parseJsonObject(this.decodeBase64UrlStrict(headerPart));

    // Algorithm first, before any key work or payload trust: RS256 only.
    // This rejects "none" (including its empty signature part) and
    // symmetric confusion (HS256) without touching keys.
    if (header.alg !== "RS256") throw this.makeError("bad-alg");
    const kid = header.kid;
    if (typeof kid !== "string" || kid === "") throw this.makeError("missing-kid");

    if (payloadPart.length === 0 || signaturePart.length === 0) {
      throw this.makeError("malformed");
    }
    const payload = this.parseJsonObject(this.decodeBase64UrlStrict(payloadPart));
    const signature = this.decodeBase64UrlStrict(signaturePart);

    const jwk = await this.keyForKid(kid);
    let publicKey;
    try {
      publicKey = createPublicKey({ key: jwk as unknown as JwkKeyInput, format: "jwk" });
    } catch {
      throw this.makeError("jwks-unavailable");
    }
    let signatureOk = false;
    try {
      const verify = createVerify("RSA-SHA256");
      verify.update(`${headerPart}.${payloadPart}`, "ascii");
      verify.end();
      signatureOk = verify.verify({ key: publicKey, padding: constants.RSA_PKCS1_PADDING }, signature);
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) throw this.makeError("bad-signature");

    const nowMs = this.now();
    if (!this.issuerMatches(payload.iss)) throw this.makeError("wrong-issuer");
    if (payload.aud !== this.expectedAudience) throw this.makeError("wrong-audience");

    const exp = payload.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) throw this.makeError("malformed");
    // Strict expiry with no clock-skew allowance.
    if (exp * 1000 <= nowMs) throw this.makeError("expired");

    const iat = payload.iat;
    if (typeof iat !== "number" || !Number.isFinite(iat)) throw this.makeError("malformed");
    if (iat * 1000 > nowMs + FUTURE_SKEW_MS) throw this.makeError("not-yet-valid");

    if (this.checkNbf && payload.nbf !== undefined) {
      const nbf = payload.nbf;
      if (typeof nbf !== "number" || !Number.isFinite(nbf)) throw this.makeError("malformed");
      if (nbf * 1000 > nowMs + FUTURE_SKEW_MS) throw this.makeError("not-yet-valid");
    }

    const sub = payload.sub;
    if (typeof sub !== "string" || sub === "" || sub.length > this.maxSubjectLength) {
      throw this.makeError("missing-subject");
    }

    return payload;
  }
}
