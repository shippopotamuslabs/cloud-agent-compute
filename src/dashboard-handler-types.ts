// Shared plumbing types for the extracted dashboard route handlers
// (dashboard-github.ts, dashboard-mcp-tokens.ts): the callback
// signatures the dashboard handler supplies and the request object it
// dispatches with. One definition here so a signature change lands in
// exactly one place.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Daemon } from "./daemon.js";
import type { Principal } from "./principal.js";

export type DashboardSendJson = (res: ServerResponse, status: number, value: unknown) => void;
export type DashboardReadRequestBody = (
  req: IncomingMessage,
  res: ServerResponse,
  tooLargeMsg: string,
) => Promise<string | null>;
/** Collect a request body as raw bytes; null when it exceeds maxBytes. */
export async function readRawRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export type DashboardParseJsonObject = (
  body: string,
  res: ServerResponse,
  errorMessage: string,
) => Record<string, unknown> | null;

export type DashboardParseOptionalJsonObject = (
  body: string,
  res: ServerResponse,
  errorMessage: string,
) => Record<string, unknown> | null;

/** Empty bodies become {}. Invalid JSON answers 400 with errorMessage. */
export function parseOptionalJsonObject(
  body: string,
  res: ServerResponse,
  sendJson: DashboardSendJson,
  errorMessage: string,
  invalidJsonMessage = errorMessage,
): Record<string, unknown> | null {
  if (body.trim().length === 0) return {};
  try {
    const raw = JSON.parse(body) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      sendJson(res, 400, { error: errorMessage });
      return null;
    }
    return raw as Record<string, unknown>;
  } catch {
    sendJson(res, 400, { error: invalidJsonMessage });
    return null;
  }
}

/** The request object the dashboard handler dispatches to a route handler with. */
export interface DashboardHandlerRequest {
  daemon: Daemon;
  principal: Principal;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  /** Full request URL, for handlers that read query params (the paged routes). */
  url: URL;
  sendJson: DashboardSendJson;
  readRequestBody: DashboardReadRequestBody;
  parseJsonObject: DashboardParseJsonObject;
  parseOptionalJsonObject: DashboardParseOptionalJsonObject;
}
