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

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "./mcp.js";
import type { Principal } from "./principal.js";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";

export interface McpHttpAuthOptions {
  /** Per-user token resolution (ENC-803): presented bearer -> tenant principal, or null. */
  resolveTokenPrincipal?: (presented: string) => Principal | null;
}

function presentedBearer(req: IncomingMessage): string | null {
  const header = req.headers.authorization ?? "";
  return header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function bearerMatches(req: IncomingMessage, expected: string): boolean {
  const header = req.headers.authorization ?? "";
  const provided = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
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
  if (token && bearerMatches(req, token)) {
    actingPrincipal = mcp.defaultPrincipal();
  } else if (authOptions?.resolveTokenPrincipal) {
    const presented = presentedBearer(req);
    if (presented) actingPrincipal = authOptions.resolveTokenPrincipal(presented);
  }
  if (!actingPrincipal) {
    // Log only the PRESENTED header's shape; the expected credential's
    // fingerprint would be an offline brute-force oracle (audit F5).
    const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
    const header = req.headers.authorization ?? "";
    process.stderr.write(
      `[cac] mcp 401: auth=${header ? `present len${header.length} fp${fp(header)}` : "absent"}\n`,
    );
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

  // Legacy bearer success acts as the owner break-glass principal;
  // per-user token success acts as the token owner's tenant principal.
  // Firebase ID tokens are accepted on neither path and never reach here.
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
