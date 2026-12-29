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

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";
import { tenantPrincipal, type Principal } from "./principal.js";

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

  const key = lookupKey(keyring, header.kid);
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
  const iat = payload.iat;
  const exp = payload.exp;
  if (iat > nowMs + CAC_ASSERTION_CLOCK_SKEW_MS || exp - iat > CAC_ASSERTION_TTL_MS) {
    return { ok: false, code: "malformed" };
  }

  if (exp <= nowMs) {
    return { ok: false, code: "expired" };
  }

  // Replay is checked last, and only here: a token that failed any
  // earlier check must not burn its jti.
  if (!replayCache.checkAndRecord(payload.jti, payload.exp, nowMs)) {
    return { ok: false, code: "replayed" };
  }

  return { ok: true, tenantUid: payload.sub, jti: payload.jti };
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

// ---- Shared transport resolution (CAC-96 fix round, structure F1) ----
//
// One resolver drives both assertion surfaces: the /mcp gateway
// path (mcp-http.ts, ENC-1031) and the artifact fetch routes
// (dashboard-artifacts.ts, CAC-96). It owns the resolve ordering —
// service credential, assertion verification, break-glass
// retirement, per-user token fallback — plus the shared side
// effects: security log lines (codes only, never credential
// values), auth telemetry events, and throttle bookkeeping under
// the caller's scope. Callers own the HTTP response and pass
// surface switches for their own behaviour:
//
// - `assertionRequired` (artifact routes): an absent assertion
//   refuses outright, and the service credential plus a verified
//   assertion are the only way in. No break-glass or token path.
// - `defaultPrincipal` / `resolveTokenPrincipal` /
//   `breakglassBearerRetired` (/mcp only): the legacy direct-call
//   paths, consulted exactly as mcp-http.ts ordered them before
//   the extraction.
// - `logGatewayCall` / `logRefusalShape` (/mcp only): the audit
//   line naming both identities on a gateway call, and the
//   presented-header shape line on the generic refusal. The
//   shape line logs only what was presented; the expected
//   credential's fingerprint would be an offline brute-force
//   oracle (audit F5).

/**
 * The presented assertion, or null when the header is absent. Presence
 * is decided by the header key alone, never by the value: Node trims a
 * whitespace-only header value to the empty string, and an empty value
 * must still count as a presented assertion so the verifier refuses it
 * as malformed. Returning null for an empty value would silently
 * downgrade a gateway call to the owner break-glass principal.
 */
export function presentedAssertion(req: IncomingMessage): string | null {
  if (!Object.prototype.hasOwnProperty.call(req.headers, CAC_ASSERTION_HEADER_NAME)) {
    return null;
  }
  const raw = req.headers[CAC_ASSERTION_HEADER_NAME];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

/** The presented Bearer value, or null when no Bearer header is present. */
export function presentedBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

/** Constant-time Bearer match; a missing expected credential never matches. */
export function bearerMatches(req: IncomingMessage, expected: string | null | undefined): boolean {
  if (!expected) return false;
  const provided = presentedBearer(req);
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Auth telemetry event (shape shared with the /mcp transport's event type). */
export interface AssertionAuthEvent {
  outcome: "ok" | "refused";
  auth: "legacy" | "assertion" | "token" | "none";
  reason?: string;
}

export interface AssertionResolverRequest {
  req: IncomingMessage;
  /** Throttle bookkeeping; the scope names the calling surface's domain. */
  throttle?: AuthThrottle;
  throttleScope: string;
  /** Stderr prefix for security lines, e.g. "[cac] mcp" or "[cac] artifact-fetch". */
  logPrefix: string;
  /** Legacy service credential transporting assertions; null when unconfigured. */
  serviceToken: string | null;
  verifyTenantAssertion?: TenantAssertionVerifier;
  onAuthEvent?: (event: AssertionAuthEvent) => void;
  /** Artifact routes: assertion absent refuses; no direct-call paths exist. */
  assertionRequired?: boolean;
  /** When false, the caller owns the throttle success record; failure recording is unchanged. Unset keeps resolver-owned success (default). */
  recordThrottleSuccess?: boolean;
  /** /mcp only: presented Bearer value -> tenant principal, or null. */
  resolveTokenPrincipal?: (presented: string) => Principal | null;
  /** /mcp only: principal for a bare service-credential call. */
  defaultPrincipal?: () => Principal;
  /** /mcp only: refuse the bare service credential (ENC-1044). */
  breakglassBearerRetired?: boolean;
  /** Wire error for the generic refusal (the /mcp unauthenticated body). */
  unauthenticatedError?: string;
  /** /mcp only: audit-log both identities on a gateway call. */
  logGatewayCall?: boolean;
  /** /mcp only: shape-log the presented header on the generic refusal. */
  logRefusalShape?: boolean;
}

export type AssertionResolverResult =
  | { ok: true; principal: Principal; via: "assertion" | "legacy" | "token" }
  | { ok: false; error: string };

function emitAssertionAuth(
  request: AssertionResolverRequest,
  ev: AssertionAuthEvent,
): void {
  try {
    request.onAuthEvent?.(ev);
  } catch {
    /* telemetry must not break auth */
  }
}

/**
 * Resolve the acting principal for one assertion-surface request.
 * On refusal the resolver has already written the security log
 * line, emitted the telemetry event, and slept the throttle
 * delay; the caller answers 401 with `{error}` from the result.
 * On success the throttle success is recorded before returning.
 */
export async function resolveAssertionAuth(
  request: AssertionResolverRequest,
): Promise<AssertionResolverResult> {
  const { req, throttle, throttleScope, logPrefix } = request;
  const fail = async (
    error: string,
    logLine: string | null,
    auth: AssertionAuthEvent["auth"],
    reason?: string,
  ): Promise<AssertionResolverResult> => {
    if (logLine !== null) process.stderr.write(logLine);
    emitAssertionAuth(request, {
      outcome: "refused",
      auth,
      ...(reason !== undefined ? { reason } : {}),
    });
    if (throttle) await sleep(throttle.recordFailure(clientKey(req, throttleScope)));
    return { ok: false, error };
  };

  const assertion = presentedAssertion(req);
  const serviceBearerOk = bearerMatches(req, request.serviceToken);
  let actingPrincipal: Principal | null = null;
  let via: "assertion" | "legacy" | "token" = "legacy";

  if (request.assertionRequired && assertion === null) {
    return fail(
      "assertion_required",
      `${logPrefix} security: assertion_required (tenant assertion absent)\n`,
      "assertion",
      "assertion_required",
    );
  }

  if (serviceBearerOk) {
    if (assertion !== null) {
      // Gateway-forwarded call (ENC-1031): the service credential is
      // valid, so the assertion decides the tenant, or the call is
      // refused here, before any tool executes. Fail closed when the
      // daemon has no assertion keyring configured.
      if (!request.verifyTenantAssertion) {
        return fail(
          "assertion_unconfigured",
          `${logPrefix} security: assertion_unconfigured (tenant assertion presented, no assertion secret configured)\n`,
          "assertion",
          "assertion_unconfigured",
        );
      }
      const verified = request.verifyTenantAssertion(assertion);
      if (!verified.ok) {
        return fail(
          `assertion_${verified.code}`,
          `${logPrefix} security: assertion_${verified.code} (gateway tenant assertion refused)\n`,
          "assertion",
          `assertion_${verified.code}`,
        );
      }
      actingPrincipal = tenantPrincipal(verified.tenantUid);
      via = "assertion";
      emitAssertionAuth(request, { outcome: "ok", auth: "assertion" });
      if (request.logGatewayCall) {
        // Audit: a gateway-forwarded call carries both identities, the
        // service credential that transported it and the asserted tenant
        // it acts as.
        process.stderr.write(
          `${logPrefix} gateway call: service=legacy-Bearer [REDACTED]${verified.tenantUid} jti=${verified.jti}\n`,
        );
      }
    } else if (request.breakglassBearerRetired) {
      // Retirement flag set (ENC-1044): the shared bearer transports
      // gateway assertions only. A bearer call with no assertion is the
      // retired break-glass path, refused here before any tool runs.
      return fail(
        "breakglass_bearer_retired",
        `${logPrefix} security: breakglass_bearer_retired (legacy bearer presented with no tenant assertion, retirement flag set)\n`,
        "legacy",
        "breakglass_bearer_retired",
      );
    } else if (request.defaultPrincipal) {
      actingPrincipal = request.defaultPrincipal();
      via = "legacy";
    }
  } else if (request.assertionRequired) {
    return fail(
      "assertion_without_service_credential",
      `${logPrefix} security: assertion_without_service_credential (tenant assertion presented, service credential invalid or absent)\n`,
      "assertion",
      "assertion_without_service_credential",
    );
  } else if (request.resolveTokenPrincipal) {
    const presented = presentedBearer(req);
    if (presented) actingPrincipal = request.resolveTokenPrincipal(presented);
    if (actingPrincipal && assertion !== null) {
      // A per-user token resolved while an assertion is presented. The
      // assertion is honored only behind the service credential, and
      // silently dropping it here would run the call as the token
      // owner's tenant instead of the asserted one. Refuse, and log
      // the security event the gateway contract promises.
      return fail(
        "assertion_without_service_credential",
        `${logPrefix} security: assertion_without_service_credential (tenant assertion presented with a per-user token, service credential invalid or absent)\n`,
        "token",
        "assertion_without_service_credential",
      );
    }
    if (actingPrincipal) via = "token";
  }

  if (actingPrincipal) {
    // Distinguish legacy vs token success when no assertion was involved.
    // Assertion ok already emitted above; avoid double emit by checking assertion.
    if (assertion === null) {
      emitAssertionAuth(request, { outcome: "ok", auth: serviceBearerOk ? "legacy" : "token" });
    }
    if (throttle && request.recordThrottleSuccess !== false) {
      throttle.recordSuccess(clientKey(req, throttleScope));
    }
    return { ok: true, principal: actingPrincipal, via };
  }

  // Generic refusal. An assertion that reached this point arrived
  // without the service credential: it was never consulted and
  // carries no authority.
  if (assertion !== null) {
    process.stderr.write(
      `${logPrefix} security: assertion_without_service_credential (tenant assertion presented, service credential invalid or absent)\n`,
    );
  }
  if (request.logRefusalShape) {
    // Log only the PRESENTED header's shape; the expected credential's
    // fingerprint would be an offline brute-force oracle (audit F5).
    const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
    const header = req.headers.authorization ?? "";
    process.stderr.write(
      `${logPrefix} 401: auth=${header ? `present len${header.length} fp${fp(header)}` : "absent"}\n`,
    );
  }
  emitAssertionAuth(request, {
    outcome: "refused",
    auth: assertion !== null ? "assertion" : "none",
    ...(assertion !== null ? { reason: "assertion_without_service_credential" } : {}),
  });
  if (throttle) await sleep(throttle.recordFailure(clientKey(req, throttleScope)));
  return { ok: false, error: request.unauthenticatedError ?? "unauthorized: mcp token required" };
}
