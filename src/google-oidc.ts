// Server-side Google sign-in for the dashboard (ENC-1045): an OpenID
// Connect authorization-code flow the daemon runs end to end, replacing
// the Firebase web SDK popup flow (ENC-1044). The login page ships no
// Google client-side script at all: the browser follows a plain link
// to the start endpoint, Google redirects back to the callback, and
// every verification step happens here, server-side.
//
// Flow shape:
//   1. begin() mints a single-use transaction (state, nonce, PKCE
//      verifier) held in server memory for ten minutes, bound to the
//      browser by a transient cookie carrying the transaction id.
//   2. The callback checks state and the transaction cookie, consumes
//      the transaction, and exchanges the code at Google's token
//      endpoint with the client secret (server-side only; the secret
//      arrives from Fly secrets through config, never from the repo).
//   3. The returned Google ID token verifies against Google's JWKS:
//      RS256, issuer accounts.google.com, audience = the OAuth client
//      id, strict expiry, and the nonce from the transaction.
//   4. The verified Google ID token exchanges for a Firebase ID token
//      through Identity Toolkit's signInWithIdp, the same exchange the
//      Firebase web SDK performs client-side. The daemon verifies that
//      token with its Firebase verifier and builds the principal
//      through principalFromFirebaseClaims, so principal construction
//      (tenant, or operator on the strict admin claim) is identical to
//      POST /api/auth/firebase by construction, and custom claims ride
//      the Firebase token exactly as they do on the exchange route.
//
// Zero runtime dependencies: node:crypto and global fetch only, the
// same verification discipline as firebase-auth.ts. Errors carry a
// stable machine-readable reason only, never token material, codes, or
// upstream response bodies; the dashboard maps every failure to the
// one generic login error.

import { constants, createHash, createPublicKey, createVerify, randomBytes, timingSafeEqual } from "node:crypto";
import {
  principalFromFirebaseClaims,
  type FirebaseClaims,
  type FirebaseIdTokenVerifierLike,
  type FirebaseJwk,
} from "./firebase-auth.js";
import type { Principal } from "./principal.js";

export type GoogleOidcErrorReason =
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
  | "jwks-unavailable"
  | "state-unknown"
  | "state-expired"
  | "transaction-mismatch"
  | "code-missing"
  | "exchange-failed"
  | "nonce-mismatch"
  | "identity-unresolved";

export class GoogleOidcError extends Error {
  readonly reason: GoogleOidcErrorReason;

  constructor(reason: GoogleOidcErrorReason) {
    super(`google sign-in rejected (${reason})`);
    this.name = "GoogleOidcError";
    this.reason = reason;
  }
}

/** Typed subset of a verified Google ID-token payload. */
export interface GoogleClaims {
  sub: string;
  iss: string;
  aud: string;
  exp: number;
  iat: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
  [key: string]: unknown;
}

export interface GoogleJwksFetchResult {
  keys: FirebaseJwk[];
  maxAgeSec?: number;
}

export interface GoogleIdTokenVerifierOptions {
  /** OAuth 2.0 client id; the expected token audience. Required. */
  clientId: string;
  /** JWKS source override for tests. Defaults to Google's OAuth2 JWKS with a short timeout. */
  fetchJwks?: () => Promise<GoogleJwksFetchResult>;
  /** Clock override in epoch ms, for tests. */
  now?: () => number;
}

/** Minimal verifier surface the flow depends on. */
export interface GoogleIdTokenVerifierLike {
  verify(token: string): Promise<GoogleClaims>;
}

const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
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

function decodeBase64UrlStrict(part: string): Buffer {
  if (!BASE64URL_RE.test(part)) throw new GoogleOidcError("malformed");
  const unpadded = part.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) throw new GoogleOidcError("malformed");
  const buf = Buffer.from(unpadded, "base64url");
  if (buf.toString("base64url") !== unpadded) throw new GoogleOidcError("malformed");
  return buf;
}

function parseJsonObject(buf: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new GoogleOidcError("malformed");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GoogleOidcError("malformed");
  }
  return parsed as Record<string, unknown>;
}

async function fetchGoogleJwks(): Promise<GoogleJwksFetchResult> {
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

type JwkKeyInput = Extract<Parameters<typeof createPublicKey>[0], { format: "jwk" }>["key"];

/**
 * Google ID-token verifier with the firebase-auth.ts cache discipline:
 * keys cached by kid under the JWKS max-age (capped at 1h, floored at
 * 60s), one refresh on an unknown kid subject to a minimum refresh
 * interval so unauthenticated tokens cannot hammer Google's endpoint.
 * Reuse one instance per process so the cache survives across calls.
 */
export class GoogleIdTokenVerifier implements GoogleIdTokenVerifierLike {
  private readonly clientId: string;
  private readonly fetchJwks: () => Promise<GoogleJwksFetchResult>;
  private readonly now: () => number;
  private keysByKid = new Map<string, FirebaseJwk>();
  private cacheExpiresAt = 0;
  private lastRefreshAttemptAt: number | null = null;
  private inflight: Promise<void> | null = null;

  constructor(opts: GoogleIdTokenVerifierOptions) {
    if (!opts.clientId) throw new Error("google verifier requires a clientId");
    this.clientId = opts.clientId;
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
        if (err instanceof GoogleOidcError) throw err;
        throw new GoogleOidcError("jwks-unavailable");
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
      this.lastRefreshAttemptAt === null || now - this.lastRefreshAttemptAt >= JWKS_MIN_REFRESH_INTERVAL_MS;
    if (!cacheEmptyOrExpired && !intervalElapsed && this.inflight === null) {
      throw new GoogleOidcError("unknown-kid");
    }
    await this.refreshJwks();
    const key = this.keysByKid.get(kid);
    if (!key) throw new GoogleOidcError("unknown-kid");
    return key;
  }

  async verify(token: string): Promise<GoogleClaims> {
    if (typeof token !== "string") throw new GoogleOidcError("malformed");
    const parts = token.split(".");
    if (parts.length !== 3) throw new GoogleOidcError("malformed");
    const [headerPart, payloadPart, signaturePart] = parts;
    const header = parseJsonObject(decodeBase64UrlStrict(headerPart));

    // Algorithm first, before any key work or payload trust: RS256 only.
    if (header.alg !== "RS256") throw new GoogleOidcError("bad-alg");
    const kid = header.kid;
    if (typeof kid !== "string" || kid === "") throw new GoogleOidcError("missing-kid");

    if (payloadPart.length === 0 || signaturePart.length === 0) {
      throw new GoogleOidcError("malformed");
    }
    const payload = parseJsonObject(decodeBase64UrlStrict(payloadPart));
    const signature = decodeBase64UrlStrict(signaturePart);

    const jwk = await this.keyForKid(kid);
    let publicKey;
    try {
      publicKey = createPublicKey({ key: jwk as unknown as JwkKeyInput, format: "jwk" });
    } catch {
      throw new GoogleOidcError("jwks-unavailable");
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
    if (!signatureOk) throw new GoogleOidcError("bad-signature");

    const nowMs = this.now();
    if (typeof payload.iss !== "string" || !GOOGLE_ISSUERS.has(payload.iss)) {
      throw new GoogleOidcError("wrong-issuer");
    }
    if (payload.aud !== this.clientId) throw new GoogleOidcError("wrong-audience");

    const exp = payload.exp;
    if (typeof exp !== "number" || !Number.isFinite(exp)) throw new GoogleOidcError("malformed");
    // Strict expiry with no clock-skew allowance.
    if (exp * 1000 <= nowMs) throw new GoogleOidcError("expired");

    const iat = payload.iat;
    if (typeof iat !== "number" || !Number.isFinite(iat)) throw new GoogleOidcError("malformed");
    if (iat * 1000 > nowMs + FUTURE_SKEW_MS) throw new GoogleOidcError("not-yet-valid");

    const sub = payload.sub;
    if (typeof sub !== "string" || sub === "" || sub.length > 255) {
      throw new GoogleOidcError("missing-subject");
    }

    return payload as unknown as GoogleClaims;
  }
}

/**
 * Exchange of a verified Google ID token for a Firebase ID token, via
 * Identity Toolkit's signInWithIdp endpoint under the project's web
 * API key (a public identifier, the same key the shipped Firebase web
 * config carries). This is the server-side twin of the exchange the
 * Firebase web SDK performs after a popup sign-in: it resolves the
 * Google identity to the Firebase user for the project and returns a
 * Firebase ID token carrying that user's custom claims.
 */
export interface FirebaseIdpExchangerLike {
  exchangeGoogleIdToken(googleIdToken: string): Promise<string>;
}

export interface FirebaseIdpExchangerOptions {
  /** Firebase web API key for the project (public identifier). */
  apiKey: string;
  /** Origin the IdP request is attributed to; an authorized domain for the project. */
  requestUri: string;
  /** Endpoint override for tests. Defaults to the Identity Toolkit v1 endpoint. */
  apiUrl?: string;
  fetchFn?: typeof fetch;
}

const IDENTITY_TOOLKIT_URL = "https://identitytoolkit.googleapis.com/v1";
const REQUEST_TIMEOUT_MS = 5_000;

export class FirebaseIdpExchanger implements FirebaseIdpExchangerLike {
  private readonly apiKey: string;
  private readonly requestUri: string;
  private readonly apiUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(opts: FirebaseIdpExchangerOptions) {
    if (!opts.apiKey || !opts.requestUri) throw new Error("idp exchanger requires apiKey and requestUri");
    this.apiKey = opts.apiKey;
    this.requestUri = opts.requestUri;
    this.apiUrl = (opts.apiUrl ?? IDENTITY_TOOLKIT_URL).replace(/\/$/, "");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async exchangeGoogleIdToken(googleIdToken: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(
        `${this.apiUrl}/accounts:signInWithIdp?key=${encodeURIComponent(this.apiKey)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            postBody: `id_token=${encodeURIComponent(googleIdToken)}&providerId=google.com`,
            requestUri: this.requestUri,
            returnIdpCredential: true,
            returnSecureToken: true,
          }),
          signal: controller.signal,
        },
      );
      if (!res.ok) throw new GoogleOidcError("identity-unresolved");
      const body = (await res.json()) as { idToken?: unknown };
      if (typeof body.idToken !== "string" || body.idToken === "") {
        throw new GoogleOidcError("identity-unresolved");
      }
      return body.idToken;
    } catch (err) {
      if (err instanceof GoogleOidcError) throw err;
      throw new GoogleOidcError("identity-unresolved");
    } finally {
      clearTimeout(timer);
    }
  }
}

interface OidcTransaction {
  transactionId: string;
  nonce: string;
  codeVerifier: string;
  expiresAt: number;
}

export interface GoogleOidcFlowOptions {
  clientId: string;
  /** OAuth client secret. Server-side only; never logged, never rendered. */
  clientSecret: string;
  redirectUri: string;
  /** Verifier for Google ID tokens. Defaults to a GoogleIdTokenVerifier for clientId. */
  googleVerifier?: GoogleIdTokenVerifierLike;
  /** Google token -> Firebase token exchange. Required. */
  exchanger: FirebaseIdpExchangerLike;
  /** Verifier for the Firebase token the exchanger returns. Required. */
  firebaseVerifier: FirebaseIdTokenVerifierLike;
  /** Fetch override for the token endpoint, for tests. */
  fetchFn?: typeof fetch;
  /** Clock override in epoch ms, for tests. */
  now?: () => number;
  /** Randomness override for tests. */
  randomBytes?: (size: number) => Buffer;
  /** Transaction lifetime; defaults to ten minutes. */
  transactionTtlMs?: number;
  /** Endpoint overrides for tests. */
  authorizeUrl?: string;
  tokenUrl?: string;
}

/** Minimal flow surface the dashboard depends on. */
export interface GoogleOidcFlowLike {
  begin(): { location: string; transactionId: string };
  complete(input: { code?: string; state?: string; transactionId?: string }): Promise<Principal>;
}

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_TRANSACTION_TTL_MS = 10 * 60 * 1000;

function timingSafeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * The authorization-code flow itself: transaction store plus the two
 * endpoint brains. Transactions live in process memory only, are
 * single-use (consumed before the code exchange runs, so a replayed
 * callback always misses), and expire with the transaction TTL.
 */
export class GoogleOidcFlow implements GoogleOidcFlowLike {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly googleVerifier: GoogleIdTokenVerifierLike;
  private readonly exchanger: FirebaseIdpExchangerLike;
  private readonly firebaseVerifier: FirebaseIdTokenVerifierLike;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly random: (size: number) => Buffer;
  private readonly transactionTtlMs: number;
  private readonly authorizeUrl: string;
  private readonly tokenUrl: string;
  private readonly transactions = new Map<string, OidcTransaction>();

  constructor(opts: GoogleOidcFlowOptions) {
    if (!opts.clientId || !opts.clientSecret || !opts.redirectUri) {
      throw new Error("google oidc flow requires clientId, clientSecret, and redirectUri");
    }
    this.clientId = opts.clientId;
    this.clientSecret = opts.clientSecret;
    this.redirectUri = opts.redirectUri;
    this.googleVerifier = opts.googleVerifier ?? new GoogleIdTokenVerifier({ clientId: opts.clientId });
    this.exchanger = opts.exchanger;
    this.firebaseVerifier = opts.firebaseVerifier;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.randomBytes ?? ((size) => randomBytes(size));
    this.transactionTtlMs = opts.transactionTtlMs ?? DEFAULT_TRANSACTION_TTL_MS;
    this.authorizeUrl = opts.authorizeUrl ?? GOOGLE_AUTHORIZE_URL;
    this.tokenUrl = opts.tokenUrl ?? GOOGLE_TOKEN_URL;
  }

  begin(): { location: string; transactionId: string } {
    this.sweepExpired();
    const state = this.random(32).toString("hex");
    const transaction: OidcTransaction = {
      transactionId: this.random(32).toString("hex"),
      nonce: this.random(32).toString("hex"),
      codeVerifier: this.random(32).toString("base64url"),
      expiresAt: this.now() + this.transactionTtlMs,
    };
    this.transactions.set(state, transaction);
    const challenge = createHash("sha256").update(transaction.codeVerifier, "ascii").digest("base64url");
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: "code",
      scope: "openid email profile",
      state,
      nonce: transaction.nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return { location: `${this.authorizeUrl}?${params.toString()}`, transactionId: transaction.transactionId };
  }

  async complete(input: { code?: string; state?: string; transactionId?: string }): Promise<Principal> {
    const state = input.state;
    if (!state) throw new GoogleOidcError("state-unknown");
    const transaction = this.transactions.get(state);
    if (!transaction) throw new GoogleOidcError("state-unknown");
    // Single-use: consume before any network step, whatever happens next.
    this.transactions.delete(state);
    if (transaction.expiresAt <= this.now()) throw new GoogleOidcError("state-expired");
    if (!input.transactionId || !timingSafeStringEqual(input.transactionId, transaction.transactionId)) {
      throw new GoogleOidcError("transaction-mismatch");
    }
    if (!input.code) throw new GoogleOidcError("code-missing");

    const googleIdToken = await this.exchangeCode(input.code, transaction.codeVerifier);
    const googleClaims = await this.googleVerifier.verify(googleIdToken);
    if (googleClaims.nonce !== transaction.nonce) throw new GoogleOidcError("nonce-mismatch");

    let firebaseToken: string;
    try {
      firebaseToken = await this.exchanger.exchangeGoogleIdToken(googleIdToken);
    } catch (err) {
      if (err instanceof GoogleOidcError) throw err;
      throw new GoogleOidcError("identity-unresolved");
    }
    let firebaseClaims: FirebaseClaims;
    try {
      firebaseClaims = await this.firebaseVerifier.verify(firebaseToken);
    } catch {
      throw new GoogleOidcError("identity-unresolved");
    }
    return principalFromFirebaseClaims(firebaseClaims);
  }

  private async exchangeCode(code: string, codeVerifier: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await this.fetchFn(this.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: this.clientId,
          client_secret: this.clientSecret,
          redirect_uri: this.redirectUri,
          grant_type: "authorization_code",
          code_verifier: codeVerifier,
        }).toString(),
        signal: controller.signal,
      });
      if (!res.ok) throw new GoogleOidcError("exchange-failed");
      const body = (await res.json()) as { id_token?: unknown };
      if (typeof body.id_token !== "string" || body.id_token === "") {
        throw new GoogleOidcError("exchange-failed");
      }
      return body.id_token;
    } catch (err) {
      if (err instanceof GoogleOidcError) throw err;
      throw new GoogleOidcError("exchange-failed");
    } finally {
      clearTimeout(timer);
    }
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const [state, tx] of this.transactions) {
      if (tx.expiresAt <= now) this.transactions.delete(state);
    }
  }
}
