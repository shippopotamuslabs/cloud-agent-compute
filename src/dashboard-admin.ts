// Operator-only admin routes (ENC-1005), extracted from the dashboard
// handler like the GitHub installation and MCP token routes: tenant
// rollups, the rate card, vault and reconciler status, and the
// per-tenant event budget setter. Operator principals only: the
// section gate below returns false for tenant principals, so every
// admin API path falls through to the dashboard handler's final
// 404/405 answers and reads as absent, byte-identical to an unknown
// route. Operator principals arrive two ways: the legacy break-glass
// credentials, and a Firebase sign-in whose verified claims carry the
// admin custom claim (ENC-1044, the dashboard operator principal). The
// dashboard handler dispatches here with one call and falls through
// when this handler returns false.

import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";
import { isOperatorPrincipal } from "./principal.js";
import { isValidTenantEventBudgetBytes } from "./store.js";

export type { DashboardParseJsonObject, DashboardReadRequestBody, DashboardSendJson } from "./dashboard-handler-types.js";
export type DashboardAdminRequest = DashboardHandlerRequest;

/** Returns true when the request was an admin route and was handled. */
export async function handleDashboardAdmin(request: DashboardAdminRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, sendJson, readRequestBody, parseJsonObject } = request;

  // Section-level operator gate: principals short of operator never
  // reach a route body, so the tenant-absent behavior does not depend
  // on fall-through ordering past each route.
  if (path.startsWith("/api/admin/") && !isOperatorPrincipal(principal)) return false;

  if (req.method === "GET" && path === "/api/admin/tenants") {
    sendJson(res, 200, daemon.getAdminTenantRollups());
    return true;
  }
  if (req.method === "GET" && path === "/api/admin/rate-card") {
    sendJson(res, 200, daemon.getAdminRateCard());
    return true;
  }
  if (req.method === "GET" && path === "/api/admin/vault-status") {
    sendJson(res, 200, daemon.getVaultStatus());
    return true;
  }
  if (req.method === "GET" && path === "/api/admin/reconciler") {
    sendJson(res, 200, daemon.getReconcilerStatus());
    return true;
  }
  if (req.method === "POST" && path === "/api/admin/budget") {
    const body = await readRequestBody(req, res, "admin budget body too large");
    if (body === null) return true;
    const parsed = parseJsonObject(body, res, 'body must be JSON: {"bytes": 12345}');
    if (!parsed) return true;
    if (!("bytes" in parsed) || !isValidTenantEventBudgetBytes(parsed.bytes)) {
      sendJson(res, 400, { error: "bytes must be a positive integer or null" });
      return true;
    }
    try {
      const budgetBytes = daemon.setTenantEventBudgetBytes(parsed.bytes as number | null);
      sendJson(res, 200, { ok: true, budget_bytes: budgetBytes });
    } catch (err) {
      // Validation already returned 400 above; a throw here is the
      // durable audit append failing, in which case the budget was
      // not applied (audit-first ordering in the daemon setter).
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  return false;
}
