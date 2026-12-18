// Wake feed routes (ENC-1010), extracted from the dashboard handler
// like the GitHub installation, MCP token, admin, and environment
// routes: GET /api/wake answers the legacy pending bare array with
// no paging param, and the paged envelope (scope, limit, offset)
// when any paging param is present; POST /api/wake/<id>/delivered
// marks one record delivered. The dashboard handler dispatches
// here with one call and falls through when this handler returns
// false. Tenant principals never reach this handler: the dashboard
// gate refuses them on the wake routes before dispatch.

import { parsePagingParams } from "./dashboard-format.js";
import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";

export type { DashboardParseJsonObject, DashboardReadRequestBody, DashboardSendJson } from "./dashboard-handler-types.js";
export type DashboardWakeRequest = DashboardHandlerRequest;

/** Returns true when the request was a wake route and was handled. */
export async function handleDashboardWake(request: DashboardWakeRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, url, sendJson } = request;

  if (req.method === "GET" && path === "/api/wake") {
    // ENC-1010 opt-in paging: no paging param answers the legacy
    // pending bare array (oldest first) the hook CLI consumes.
    // scope, limit, or offset switches to the paged envelope;
    // limit without scope defaults to the pending scope.
    const paged = ["scope", "limit", "offset"].some((name) => url.searchParams.has(name));
    if (!paged) {
      sendJson(res, 200, daemon.listPendingWakes(principal));
      return true;
    }
    const scopeRaw = url.searchParams.get("scope");
    const scope = scopeRaw === null ? "pending" : scopeRaw;
    if (scope !== "pending" && scope !== "delivered" && scope !== "all") {
      sendJson(res, 400, { error: "scope must be pending, delivered, or all" });
      return true;
    }
    const paging = parsePagingParams(url);
    if ("error" in paging) {
      sendJson(res, 400, { error: paging.error });
      return true;
    }
    sendJson(res, 200, daemon.listWakeRecordsPaged(principal, { scope, limit: paging.limit, offset: paging.offset }));
    return true;
  }
  const wakeDelivered = path.match(/^\/api\/wake\/(\d+)\/delivered$/);
  if (req.method === "POST" && wakeDelivered) {
    const id = Number.parseInt(wakeDelivered[1], 10);
    if (!daemon.markWakeDelivered(id, principal)) {
      sendJson(res, 404, { error: `no undelivered wake record ${id}` });
      return true;
    }
    sendJson(res, 200, { ok: true, id });
    return true;
  }
  return false;
}
