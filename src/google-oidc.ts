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

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  principalFromFirebaseClaims,
  type FirebaseClaims,
  type FirebaseIdTokenVerifierLike,
  type FirebaseJwk,
} from "./firebase-auth.js";
import { Rs256JwksVerifier, type JwtVerifyReason } from "./jwt-verifier.js";
import type { Principal } from "./principal.js";

export type GoogleOidcErrorReason =
  | JwtVerifyReason
  | "state-unknown"
  | "state-expired"
  | "transaction-mismatch"
  | "transaction-store-full"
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
const REQUEST_TIMEOUT_MS = 5_000;

/** fetch with a hard timeout; the one timeout shape every upstream call in this module uses. */
async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchGoogleJwks(): Promise<GoogleJwksFetchResult> {
  const res = await fetchWithTimeout(fetch, GOOGLE_JWKS_URL, {});
  if (!res.ok) throw new Error("jwks http status");
  const body = (await res.json()) as { keys?: unknown };
  if (!Array.isArray(body.keys)) throw new Error("jwks shape");
  const cacheControl = res.headers.get("cache-control") ?? "";
  const match = /max-age=(\d+)/.exec(cacheControl);
  return {
    keys: body.keys as FirebaseJwk[],
    maxAgeSec: match ? Number.parseInt(match[1], 10) : undefined,
  };
}

/**
 * Google ID-token verifier: the jwt-verifier.ts core configured for
 * the Google profile (OAuth2 JWKS, accounts.google.com issuers,
 * audience = OAuth client id, subject capped at 255 chars). Reuse one
 * instance per process so the JWKS cache survives across calls.
 */
export class GoogleIdTokenVerifier implements GoogleIdTokenVerifierLike {
  private readonly core: Rs256JwksVerifier;

  constructor(opts: GoogleIdTokenVerifierOptions) {
    if (!opts.clientId) throw new Error("google verifier requires a clientId");
    this.core = new Rs256JwksVerifier({
      fetchJwks: opts.fetchJwks ?? fetchGoogleJwks,
      expectedAudience: opts.clientId,
      issuerMatches: (iss) => typeof iss === "string" && GOOGLE_ISSUERS.has(iss),
      maxSubjectLength: 255,
      makeError: (reason) => new GoogleOidcError(reason),
      now: opts.now,
    });
  }

  async verify(token: string): Promise<GoogleClaims> {
    return (await this.core.verify(token)) as unknown as GoogleClaims;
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
    try {
      const res = await fetchWithTimeout(
        this.fetchFn,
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
  /** Cap on live transactions; begin() refuses past it. Defaults to 1000. */
  maxTransactions?: number;
  /** Endpoint overrides for tests. */
  authorizeUrl?: string;
  tokenUrl?: string;
}

/** Minimal flow surface the dashboard depends on. */
export interface GoogleOidcFlowLike {
  begin(): { location: string; transactionId: string; transactionTtlMs: number };
  complete(input: { code?: string; state?: string; transactionId?: string }): Promise<Principal>;
}

const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_TRANSACTION_TTL_MS = 10 * 60 * 1000;
/**
 * Live-transaction cap. The start route is unauthenticated, so the
 * store is the one memory an internet caller can grow at will; the
 * cap keeps a flood from exhausting the daemon, and bounds the
 * begin() expiry sweep by the same number.
 */
const DEFAULT_MAX_TRANSACTIONS = 1000;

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
  private readonly maxTransactions: number;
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
    this.maxTransactions = opts.maxTransactions ?? DEFAULT_MAX_TRANSACTIONS;
    this.authorizeUrl = opts.authorizeUrl ?? GOOGLE_AUTHORIZE_URL;
    this.tokenUrl = opts.tokenUrl ?? GOOGLE_TOKEN_URL;
  }

  begin(): { location: string; transactionId: string; transactionTtlMs: number } {
    this.sweepExpired();
    if (this.transactions.size >= this.maxTransactions) {
      throw new GoogleOidcError("transaction-store-full");
    }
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
    return {
      location: `${this.authorizeUrl}?${params.toString()}`,
      transactionId: transaction.transactionId,
      transactionTtlMs: this.transactionTtlMs,
    };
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
    try {
      const res = await fetchWithTimeout(this.fetchFn, this.tokenUrl, {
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
    }
  }

  private sweepExpired(): void {
    const now = this.now();
    for (const [state, tx] of this.transactions) {
      if (tx.expiresAt <= now) this.transactions.delete(state);
    }
  }
}
