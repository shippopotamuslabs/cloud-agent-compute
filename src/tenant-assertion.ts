// Gateway tenant assertions (ENC-1031): the daemon side of the
// assertion contract the Enclave CAC gateway mints against (ENC-1030).
//
// The gateway verifies the caller's Firebase ID token, resolves the
// tenant as the verified uid, and conveys that resolution to this
// daemon as a short-lived signed assertion in the
// `x-cac-tenant-assertion` header, presented alongside the daemon's
// transport bearer (the legacy MCP credential). The transport verifies
// the assertion here before trusting the tenant for the call; the
// assertion alone, without the transport bearer, carries no authority.
//
// Token format: three base64url segments `header.payload.signature`
// (JWT-shaped, hand-rolled over node:crypto HMAC-SHA256, no JWT
// dependency, matching the zero-runtime-dependency rule). The header is
// `{alg: "HS256", typ: "cac-assertion", kid}`; the payload is
// `{sub, aud, iat, exp, jti}` where `sub` is the tenant uid. NOTE:
// `iat`/`exp` are MILLISECONDS since epoch, not the seconds JWT
// convention; both sides of this contract are ours and work in ms.
//
// Key rotation: the keyring carries a `current` key and an optional
// verify-only `previous` key, so a secret rotation overlaps cleanly:
// tokens minted just before the flip keep verifying until they expire,
// at most CAC_ASSERTION_TTL_MS later.
//
// Replay: each assertion carries a unique `jti`; verification records
// it in the replay cache only after every other check passes, so a
// failed verification never burns a jti and one assertion can be
// presented exactly once.

import { createHmac, timingSafeEqual } from "node:crypto";

export const CAC_ASSERTION_AUDIENCE = "cac-daemon";
export const CAC_ASSERTION_TTL_MS = 5 * 60 * 1000;
/**
 * Clock-skew allowance for the `iat` bound only: the gateway and the
 * daemon are separate hosts, so an assertion minted a few seconds
 * "in the future" by the daemon's clock is ordinary NTP drift, not an
 * attack. Thirty seconds covers that drift while keeping genuinely
 * future-dated assertions refused. The lifetime bound itself
 * (`exp - iat`) gets no grace: the gateway mints exactly TTL, so any
 * longer window is a minting bug or a forgery attempt.
 */
export const CAC_ASSERTION_CLOCK_SKEW_MS = 30 * 1000;
export const CAC_ASSERTION_HEADER_NAME = "x-cac-tenant-assertion";

export interface AssertionKey {
  kid: string;
  secret: string;
}

export interface AssertionKeyring {
  current: AssertionKey;
  previous?: AssertionKey;
}

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decodes one base64url segment as a JSON object. Returns undefined for
 * anything that is not well-formed base64url carrying a JSON record;
 * callers map that to the `malformed` failure.
 */
function parseJsonSegment(segment: string): Record<string, unknown> | undefined {
  if (!BASE64URL_SEGMENT.test(segment)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function sign(signingInput: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(signingInput, "utf8").digest();
}

/**
 * Replay guard for assertion verification. `checkAndRecord` returns
 * true when the jti is fresh (and records it until `expMs`), false when
 * it was already recorded and is still unexpired. Verification calls it
 * only after every other check has passed, so failed attempts never
 * burn a jti.
 */
export interface AssertionReplayCache {
  checkAndRecord(jti: string, expMs: number, nowMs: number): boolean;
}

/**
 * Process-local replay cache. Entries are pruned lazily on each call
 * once their token would be expired anyway (an expired token fails the
 * expiry check before replay is consulted, so retaining it longer
 * would buy nothing).
 */
export class InMemoryAssertionReplayCache implements AssertionReplayCache {
  private readonly recorded = new Map<string, number>();

  checkAndRecord(jti: string, expMs: number, nowMs: number): boolean {
    for (const [recordedJti, recordedExpMs] of this.recorded) {
      if (recordedExpMs <= nowMs) {
        this.recorded.delete(recordedJti);
      }
    }
    if (this.recorded.has(jti)) {
      return false;
    }
    this.recorded.set(jti, expMs);
    return true;
  }
}

export type AssertionVerifyErrorCode =
  | "malformed"
  | "unknown_kid"
  | "bad_signature"
  | "expired"
  | "wrong_audience"
  | "replayed";

export type VerifyAssertionResult =
  | { ok: true; tenantUid: string; jti: string }
  | { ok: false; code: AssertionVerifyErrorCode };

function lookupKey(keyring: AssertionKeyring, kid: string): AssertionKey | undefined {
  if (keyring.current.kid === kid) {
    return keyring.current;
  }
  if (keyring.previous && keyring.previous.kid === kid) {
    return keyring.previous;
  }
  return undefined;
}

/**
 * Verifies a tenant assertion in a fixed order: structural parse, kid
 * lookup (current key, then previous), constant-time signature check,
 * audience, lifetime bounds (iat not future-dated beyond the skew
 * allowance, total window at most CAC_ASSERTION_TTL_MS), expiry,
 * replay. Returns the resolved tenant uid on success or a typed
 * failure code; never throws on bad input.
 */
export function verifyTenantAssertion(
  token: string,
  keyring: AssertionKeyring,
  replayCache: AssertionReplayCache,
  nowMs: number,
): VerifyAssertionResult {
  // Structural parse: exactly three base64url segments, header and
  // payload decoding to JSON records, HS256 only, and every required
  // claim present with the right type. Anything else is malformed;
  // verification never throws on bad input.
  if (typeof token !== "string") {
    return { ok: false, code: "malformed" };
  }
  const segments = token.split(".");
  if (segments.length !== 3) {
    return { ok: false, code: "malformed" };
  }
  const [encodedHeader, encodedPayload, encodedSignature] = segments;
  const header = parseJsonSegment(encodedHeader);
  const payload = parseJsonSegment(encodedPayload);
  if (!header || !payload || !BASE64URL_SEGMENT.test(encodedSignature)) {
    return { ok: false, code: "malformed" };
  }
  if (
    header.alg !== "HS256" ||
    typeof header.kid !== "string" ||
    header.kid.length === 0 ||
    typeof payload.sub !== "string" ||
    payload.sub.length === 0 ||
    typeof payload.aud !== "string" ||
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    typeof payload.jti !== "string" ||
    payload.jti.length === 0
  ) {
    return { ok: false, code: "malformed" };
  }

  const key = lookupKey(keyring, header.kid as string);
  if (!key) {
    return { ok: false, code: "unknown_kid" };
  }

  const expectedSignature = sign(`${encodedHeader}.${encodedPayload}`, key.secret);
  const presentedSignature = Buffer.from(encodedSignature, "base64url");
  if (
    presentedSignature.length !== expectedSignature.length ||
    !timingSafeEqual(presentedSignature, expectedSignature)
  ) {
    return { ok: false, code: "bad_signature" };
  }

  if (payload.aud !== CAC_ASSERTION_AUDIENCE) {
    return { ok: false, code: "wrong_audience" };
  }

  // Lifetime bounds, enforced before expiry and replay so an
  // over-long token is refused on its shape and never reaches the
  // replay cache (which would otherwise retain its jti until the
  // far-future exp). A correctly signed token with a years-long
  // window or a future-dated iat breaks the documented contract
  // (assertions are short-lived, rotation overlap is at most
  // CAC_ASSERTION_TTL_MS), so both read as malformed.
  const iat = payload.iat as number;
  const exp = payload.exp as number;
  if (iat > nowMs + CAC_ASSERTION_CLOCK_SKEW_MS || exp - iat > CAC_ASSERTION_TTL_MS) {
    return { ok: false, code: "malformed" };
  }

  if (exp <= nowMs) {
    return { ok: false, code: "expired" };
  }

  // Replay is checked last, and only here: a token that failed any
  // earlier check must not burn its jti.
  if (!replayCache.checkAndRecord(payload.jti as string, payload.exp as number, nowMs)) {
    return { ok: false, code: "replayed" };
  }

  return { ok: true, tenantUid: payload.sub as string, jti: payload.jti as string };
}

/** A ready-to-inject verifier closure: keyring + replay cache + clock. */
export type TenantAssertionVerifier = (presented: string) => VerifyAssertionResult;

export function createTenantAssertionVerifier(
  keyring: AssertionKeyring,
  replayCache: AssertionReplayCache = new InMemoryAssertionReplayCache(),
  nowMs: () => number = Date.now,
): TenantAssertionVerifier {
  return (presented: string) => verifyTenantAssertion(presented, keyring, replayCache, nowMs());
}

/**
 * Builds the daemon's assertion keyring from the resolved http config.
 * Returns null when no current secret is configured: the gateway path
 * is then unconfigured, and the transport refuses any presented
 * assertion (fail closed) while direct access stays exactly as before.
 */
export function assertionKeyringFromConfig(http: {
  assertionSecret?: string;
  assertionSecretPrevious?: string;
  assertionKid: string;
  assertionKidPrevious: string;
}): AssertionKeyring | null {
  if (!http.assertionSecret) return null;
  const keyring: AssertionKeyring = {
    current: { kid: http.assertionKid, secret: http.assertionSecret },
  };
  if (http.assertionSecretPrevious) {
    keyring.previous = { kid: http.assertionKidPrevious, secret: http.assertionSecretPrevious };
  }
  return keyring;
}
