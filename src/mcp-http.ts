// MCP over Streamable HTTP: the connector-facing transport.
//
// Muse reaches the daemon through a custom connector whose client speaks
// Streamable HTTP (POST one JSON-RPC message, read one JSON response;
// notifications are answered 202 with no body). The transport is stateless:
// no Mcp-Session-Id is issued, every POST is self-contained, which matches
// the daemon's tool surface (all state lives in the event store, keyed by
// session_id arguments, not by transport connections).
//
// Auth is a dedicated bearer password (CAC_MCP_PASSWORD, or deprecated
// CAC_MCP_TOKEN), deliberately separate from the dashboard password: the
// dashboard credential can only look, the MCP credential can drive.
// Constant-time comparison, and a rejection logs shapes only, never values.

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { McpServer } from "./mcp.js";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";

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
  token: string,
  req: IncomingMessage,
  res: ServerResponse,
  throttle?: AuthThrottle,
): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed: the MCP endpoint takes POST" });
    return;
  }
  if (!bearerMatches(req, token)) {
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

  // Break-glass: MCP bearer success above is a legacy credential success,
  // so the request acts as the owner break-glass principal. Firebase
  // tokens are not accepted here (per-user MCP tokens are ENC-803); a
  // Firebase bearer fails bearerMatches and never reaches this line.
  const out = await mcp.handleJsonRpc(
    parsed as Parameters<McpServer["handleJsonRpc"]>[0],
    mcp.defaultPrincipal(),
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
