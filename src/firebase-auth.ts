// Firebase ID-token verification and tenant principal resolution.
//
// Zero runtime dependencies: verification uses only node:crypto against
// Google's public JWKS for Firebase Auth
// (https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com).
// No firebase-admin SDK, by recorded decision on ENC-800. The RS256 /
// JWKS machinery itself lives in jwt-verifier.ts (ENC-1045), shared
// with the Google OIDC verifier; this module is the Firebase
// configuration of it: securetoken JWKS, issuer
// https://securetoken.google.com/<project>, audience = project id,
// subject capped at 128 chars, nbf honored.
//
// Credential domain note: a verified Firebase ID token proves a Firebase
// uid for the configured project. It is a tenant credential for the
// dashboard surface (and, later, per-user MCP tokens under ENC-803). It
// never unlocks the wake feed, the vault endpoints, or /mcp in this
// change, and the legacy dashboard/MCP passwords never become tenant
// credentials. Rejection messages carry a stable machine-readable reason
// only, never token material.

import { dashboardOperatorPrincipal, tenantPrincipal, type Principal } from "./principal.js";
import {
  Rs256JwksVerifier,
  type JwkLike,
  type JwksFetchResultLike,
  type JwtVerifyReason,
} from "./jwt-verifier.js";

/** Minimal JWK shape this verifier consumes (RSA public keys from the JWKS). */
export type FirebaseJwk = JwkLike;

export type FirebaseAuthErrorReason = JwtVerifyReason;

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
 * Principal from verified Firebase claims (ENC-1044). Claims carrying
 * the admin custom claim (auth.token.admin === true, the Firebase
 * custom-claim shape) build the dashboard-scoped operator principal;
 * every other verified claims set builds a tenant principal through
 * tenantPrincipal(). This function is the one place the admin claim is
 * read, and it runs only on claims a verifier has already accepted, so
 * a forged or absent token can never reach it. The claim check is a
 * strict boolean true: truthy stand-ins (the string "true", 1) stay
 * tenant principals.
 */
export function principalFromFirebaseClaims(claims: FirebaseClaims): Principal {
  if (claims.admin === true) return dashboardOperatorPrincipal(claims.sub);
  return tenantPrincipal(claims.sub);
}

export type JwksFetchResult = JwksFetchResultLike;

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

/** True when the value has the three-part dotted shape of a JWT. Shape only; says nothing about validity. */
export function looksLikeJwt(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => p.length > 0);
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
 * Firebase ID-token verifier: the jwt-verifier.ts core configured for
 * the Firebase profile. The core holds the cache discipline (keys by
 * kid under the JWKS max-age, refresh on unknown kid rate-limited by
 * a minimum interval). Reuse one instance per process (the dashboard
 * does) so the cache survives across requests.
 */
export class FirebaseIdTokenVerifier implements FirebaseIdTokenVerifierLike {
  private readonly core: Rs256JwksVerifier;

  constructor(opts: FirebaseVerifierOptions) {
    if (!opts.projectId) throw new Error("firebase verifier requires a projectId");
    const projectId = opts.projectId;
    this.core = new Rs256JwksVerifier({
      fetchJwks: opts.fetchJwks ?? fetchGoogleJwks,
      expectedAudience: projectId,
      issuerMatches: (iss) => iss === `https://securetoken.google.com/${projectId}`,
      maxSubjectLength: 128,
      checkNbf: true,
      makeError: (reason) => new FirebaseAuthError(reason),
      now: opts.now,
    });
  }

  async verify(token: string): Promise<FirebaseClaims> {
    return (await this.core.verify(token)) as unknown as FirebaseClaims;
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
