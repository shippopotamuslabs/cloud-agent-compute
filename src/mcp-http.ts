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

import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "./mcp.js";
import type { Principal } from "./principal.js";
import {
  resolveAssertionAuth,
  type AssertionAuthEvent,
  type TenantAssertionVerifier,
} from "./tenant-assertion.js";
import { AuthThrottle } from "./auth-throttle.js";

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
export type McpAuthEvent = AssertionAuthEvent;

const MAX_BODY_BYTES = 4 * 1024 * 1024;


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
  // Auth resolution ordering lives in the shared assertion
  // resolver (tenant-assertion.ts, CAC-96 F1): (a) legacy bearer
  // resolves to the owner break-glass principal, gateway assertions
  // behind it; (b) per-user token -> its tenant principal (the
  // injected resolver digests the presented value and stamps
  // last_used_at on a hit; it never logs the value); (c) the
  // shared 401. The resolver also owns the security logs,
  // telemetry events, and throttle bookkeeping under the "mcp"
  // scope; this transport only answers.
  const resolved = await resolveAssertionAuth({
    req,
    throttle,
    throttleScope: "mcp",
    logPrefix: "[cac] mcp",
    serviceToken: token,
    verifyTenantAssertion: authOptions?.verifyTenantAssertion,
    onAuthEvent: authOptions?.onAuthEvent,
    resolveTokenPrincipal: authOptions?.resolveTokenPrincipal,
    defaultPrincipal: () => mcp.defaultPrincipal(),
    breakglassBearerRetired: authOptions?.breakglassBearerRetired ?? false,
    unauthenticatedError: "unauthorized: mcp token required",
    logGatewayCall: true,
    logRefusalShape: true,
  });
  if (!resolved.ok) {
    sendJson(res, 401, { error: resolved.error });
    return;
  }
  const actingPrincipal: Principal = resolved.principal;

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
