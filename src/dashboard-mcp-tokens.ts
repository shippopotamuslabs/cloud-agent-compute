// Per-user MCP token routes (ENC-803), extracted from the dashboard
// handler: mint, list, and revoke under the acting principal's tenant.
// The plaintext token appears only in the mint response. The dashboard
// handler dispatches here with one call and falls through when this
// handler returns false.

import { McpTokenValidationError } from "./mcp-tokens.js";
import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";

export type { DashboardParseJsonObject, DashboardReadRequestBody, DashboardSendJson } from "./dashboard-handler-types.js";
export type DashboardMcpTokensRequest = DashboardHandlerRequest;

/** Returns true when the request was a token route and was handled. */
export async function handleDashboardMcpTokens(
  request: DashboardMcpTokensRequest,
): Promise<boolean> {
  const { daemon, principal, req, res, path, sendJson, readRequestBody, parseJsonObject } = request;

  if (req.method === "GET" && path === "/api/mcp-tokens") {
    sendJson(res, 200, { tokens: daemon.listMcpTokens(principal) });
    return true;
  }
  if (req.method === "POST" && path === "/api/mcp-tokens") {
    const body = await readRequestBody(req, res, "mcp token body too large");
    if (body === null) return true;
    const parsed = parseJsonObject(body, res, "body must be JSON: {\"label\": \"...\"}");
    if (!parsed) return true;
    try {
      const minted = daemon.createMcpToken(principal, parsed.label);
      sendJson(res, 201, {
        id: minted.id,
        label: minted.label,
        createdAt: minted.createdAt,
        token: minted.token,
      });
    } catch (err) {
      if (err instanceof McpTokenValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }
  const mcpTokenRevoke = path.match(/^\/api\/mcp-tokens\/([^/]+)\/revoke$/);
  if (req.method === "POST" && mcpTokenRevoke) {
    const tokenId = decodeURIComponent(mcpTokenRevoke[1]);
    if (!daemon.revokeMcpToken(principal, tokenId)) {
      sendJson(res, 404, { error: "unknown mcp token" });
      return true;
    }
    sendJson(res, 200, { ok: true, id: tokenId });
    return true;
  }
  return false;
}
