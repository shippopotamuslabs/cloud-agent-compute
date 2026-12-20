// MCP over Streamable HTTP: the connector-facing transport.
//
// Muse reaches the daemon through a custom connector whose client speaks
// Streamable HTTP (POST one JSON-RPC message, read one JSON response;
// notifications are answered 202 with no body). The transport is stateless:
// no Mcp-Session-Id is issued, every POST is self-contained, which matches
// the daemon's tool surface (all state lives in the event store, keyed by
// session_id arguments, not by transport connections).
//
// Auth order per request: (a) the legacy bearer password
// (CAC_MCP_PASSWORD, or deprecated CAC_MCP_TOKEN) resolves to the owner
// break-glass principal, exactly as before; (b) a per-user MCP token
// (ENC-803) resolves to its owning tenant principal through the
// injected resolver; (c) anything else gets the same 401. Both domains
// stay separate from the dashboard credential: the dashboard credential
// can only look, an MCP credential can drive. Constant-time comparison
// for the legacy bearer, and a rejection logs shapes only, never values.
//
// Gateway assertions (ENC-1031): when the legacy bearer succeeds AND an
// `x-cac-tenant-assertion` header is present, the call is a
// gateway-forwarded call. The assertion verifies through the injected
// verifier and the call acts as the asserted tenant; any verification
// failure refuses the call before a tool runs and logs a security
// event. Header presence is what counts: a present-but-empty header is
// a presented assertion and fails closed in the verifier, never a
// direct call. The legacy bearer with no assertion header keeps the
// break-glass behavior above (the owner's direct path). An assertion
// presented without the legacy bearer is never consulted: when a
// per-user token (b) resolves, the call is refused outright rather
// than silently run as the token owner's tenant; when nothing
// resolves, the (c) refusal logs a security event.
//
// Break-glass retirement (ENC-1044): when the retirement flag is set
// (CAC_BREAKGLASS_BEARER_MODE=retire), the legacy bearer with NO
// assertion header is refused before any tool runs: the shared bearer
// keeps exactly one job, transporting gateway assertions as the
// service credential. Bearer-plus-assertion calls and per-user token
// calls are untouched. The flag defaults off, so the direct break-glass
// path stays live until the operator flips it after the dashboard
// admin sign-in and the gateway-assertion cutover are both verified.

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "./mcp.js";
import { tenantPrincipal, type Principal } from "./principal.js";
import {
  CAC_ASSERTION_HEADER_NAME,
  type TenantAssertionVerifier,
} from "./tenant-assertion.js";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";

export interface McpHttpAuthOptions {
  /** Per-user token resolution (ENC-803): presented bearer -> tenant principal, or null. */
  resolveTokenPrincipal?: (presented: string) => Principal | null;
  /**
   * Gateway tenant assertion verification (ENC-1031). Consulted only
   * after the legacy bearer succeeds and an assertion header is
   * present. Absent when no assertion secret is configured: a
   * presented assertion then fails closed.
   */
  verifyTenantAssertion?: TenantAssertionVerifier;
  onAuthEvent?: (event: McpAuthEvent) => void;
  /**
   * Break-glass retirement (ENC-1044): when true, the legacy bearer
   * presented with no assertion header is refused instead of resolving
   * to the owner break-glass principal. Defaults false (current
   * behavior: the direct break-glass path stays live).
   */
  breakglassBearerRetired?: boolean;
}
export interface McpAuthEvent { outcome: "ok" | "refused"; auth: "legacy" | "assertion" | "token" | "none"; reason?: string }
function emitAuth(opts: McpHttpAuthOptions | undefined, ev: McpAuthEvent): void { try { opts?.onAuthEvent?.(ev); } catch { /* must not break auth */ } }

/**
 * The presented assertion, or null when the header is absent. Presence
 * is decided by the header key alone, never by the value: Node trims a
 * whitespace-only header value to the empty string, and an empty value
 * must still count as a presented assertion so the verifier refuses it
 * as malformed. Returning null for an empty value would silently
 * downgrade a gateway call to the owner break-glass principal.
 */
function presentedAssertion(req: IncomingMessage): string | null {
  if (!Object.prototype.hasOwnProperty.call(req.headers, CAC_ASSERTION_HEADER_NAME)) {
    return null;
  }
  const raw = req.headers[CAC_ASSERTION_HEADER_NAME];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

function presentedBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function bearerMatches(req: IncomingMessage, expected: string): boolean {
  const provided = presentedBearer(req);
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

export async function handleMcpHttpRequest(
  mcp: McpServer,
  token: string | null,
  req: IncomingMessage,
  res: ServerResponse,
  throttle?: AuthThrottle,
  authOptions?: McpHttpAuthOptions,
): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed: the MCP endpoint takes POST" });
    return;
  }
  // (a) Legacy bearer -> owner break-glass, exactly as before. (b) Per-user
  // token -> its tenant principal. The resolver digests the presented value
  // and stamps last_used_at on a hit; it never logs the value.
  let actingPrincipal: Principal | null = null;
  const assertion = presentedAssertion(req);
  if (token && bearerMatches(req, token)) {
    if (assertion !== null) {
      // Gateway-forwarded call (ENC-1031): the service credential is
      // valid, so the assertion decides the tenant, or the call is
      // refused here, before any tool executes. Fail closed when the
      // daemon has no assertion keyring configured.
      if (!authOptions?.verifyTenantAssertion) {
        process.stderr.write(
          "[cac] mcp security: assertion_unconfigured (tenant assertion presented, no assertion secret configured)\n",
        );
        emitAuth(authOptions, {outcome:"refused", auth:"assertion", reason:"assertion_unconfigured"});
        if (throttle) await sleep(throttle.recordFailure(clientKey(req, "mcp")));
        sendJson(res, 401, { error: "assertion_unconfigured" });
        return;
      }
      const verified = authOptions.verifyTenantAssertion(assertion);
      if (!verified.ok) {
        process.stderr.write(
          `[cac] mcp security: assertion_${verified.code} (gateway tenant assertion refused)\n`,
        );
        emitAuth(authOptions, {outcome:"refused", auth:"assertion", reason:`assertion_${verified.code}`});
        if (throttle) await sleep(throttle.recordFailure(clientKey(req, "mcp")));
        sendJson(res, 401, { error: `assertion_${verified.code}` });
        return;
      }
      actingPrincipal = tenantPrincipal(verified.tenantUid);
      emitAuth(authOptions, {outcome:"ok", auth:"assertion"});
      // Audit: a gateway-forwarded call carries both identities, the
      // service credential that transported it and the asserted tenant
      // it acts as.
      process.stderr.write(
        `[cac] mcp gateway call: service=legacy-bearer tenant=${verified.tenantUid} jti=${verified.jti}\n`,
      );
    } else if (authOptions?.breakglassBearerRetired) {
      // Retirement flag set (ENC-1044): the shared bearer transports
      // gateway assertions only. A bearer call with no assertion is the
      // retired break-glass path, refused here before any tool runs.
      process.stderr.write(
        "[cac] mcp security: breakglass_bearer_retired (legacy bearer presented with no tenant assertion, retirement flag set)\n",
      );
      emitAuth(authOptions, {outcome:"refused", auth:"legacy", reason:"breakglass_bearer_retired"});
      if (throttle) await sleep(throttle.recordFailure(clientKey(req, "mcp")));
      sendJson(res, 401, { error: "breakglass_bearer_retired" });
      return;
    } else {
      actingPrincipal = mcp.defaultPrincipal();
    }
  } else if (authOptions?.resolveTokenPrincipal) {
    const presented = presentedBearer(req);
    if (presented) actingPrincipal = authOptions.resolveTokenPrincipal(presented);
    if (actingPrincipal && assertion !== null) {
      // A per-user token resolved while an assertion is presented. The
      // assertion is honored only behind the service credential, and
      // silently dropping it here would run the call as the token
      // owner's tenant instead of the asserted one. Refuse, and log
      // the security event the gateway contract promises.
      process.stderr.write(
        "[cac] mcp security: assertion_without_service_credential (tenant assertion presented with a per-user token, service credential invalid or absent)\n",
      );
      emitAuth(authOptions, {outcome:"refused", auth:"token", reason:"assertion_without_service_credential"});
      if (throttle) await sleep(throttle.recordFailure(clientKey(req, "mcp")));
      sendJson(res, 401, { error: "assertion_without_service_credential" });
      return;
    }
  }
  if (actingPrincipal) {
    // Distinguish legacy vs token success when no assertion was involved.
    // Assertion ok already emitted above; avoid double emit by checking assertion.
    if (assertion === null) {
      const isLegacy = token && bearerMatches(req, token);
      emitAuth(authOptions, {outcome:"ok", auth: isLegacy ? "legacy" : "token"});
    }
  }
  if (!actingPrincipal) {
    // An assertion that reached this point arrived without the service
    // credential: it was never consulted and carries no authority.
    if (assertion !== null) {
      process.stderr.write(
        "[cac] mcp security: assertion_without_service_credential (tenant assertion presented, service credential invalid or absent)\n",
      );
    }
    // Log only the PRESENTED header's shape; the expected credential's
    // fingerprint would be an offline brute-force oracle (audit F5).
    const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
    const header = req.headers.authorization ?? "";
    process.stderr.write(
      `[cac] mcp 401: auth=${header ? `present len${header.length} fp${fp(header)}` : "absent"}\n`,
    );
    emitAuth(authOptions, {outcome:"refused", auth: assertion!==null ? "assertion" : "none", ...(assertion!==null ? {reason:"assertion_without_service_credential"} : {})});
    if (throttle) await sleep(throttle.recordFailure(clientKey(req, "mcp")));
    sendJson(res, 401, { error: "unauthorized: mcp token required" });
    return;
  }
  throttle?.recordSuccess(clientKey(req, "mcp"));

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      sendJson(res, 413, { error: "request body too large" });
      return;
    }
    chunks.push(chunk as Buffer);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    sendJson(res, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
    return;
  }
  if (Array.isArray(parsed) || typeof parsed !== "object" || parsed === null) {
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "invalid request: single JSON-RPC object required (no batches)" },
    });
    return;
  }

  // Legacy bearer success with no assertion acts as the owner
  // break-glass principal; with a verified assertion it acts as the
  // asserted tenant; per-user token success acts as the token owner's
  // tenant principal. Firebase ID tokens are accepted on no path and
  // never reach here.
  const out = await mcp.handleJsonRpc(
    parsed as Parameters<McpServer["handleJsonRpc"]>[0],
    actingPrincipal,
  );
  if (out === null) {
    // Notification: accepted, no body (Streamable HTTP contract).
    if (!res.writableEnded && !res.destroyed) {
      res.writeHead(202, { "cache-control": "no-store" });
      res.end();
    }
    return;
  }
  sendJson(res, 200, out);
}
