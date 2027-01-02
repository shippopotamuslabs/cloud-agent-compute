// Session checkpoint list route (CAC-120), extracted from the dashboard
// handler like the environment, wake, GitHub, and admin routes: lists
// the acting tenant's session checkpoints with optional environment,
// branch, and include_expired filters. The dashboard handler dispatches
// here with one call and falls through when this handler returns false.

import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";

export type DashboardCheckpointsRequest = DashboardHandlerRequest;

/** Returns true when the request was the checkpoint list route and was handled. */
export function handleDashboardCheckpoints(request: DashboardCheckpointsRequest): boolean {
  const { daemon, principal, req, res, path, url, sendJson } = request;

  if (req.method !== "GET" || path !== "/api/checkpoints") return false;

  const rawIncludeExpired = url.searchParams.get("include_expired");
  let includeExpired = false;
  if (rawIncludeExpired !== null && rawIncludeExpired !== "") {
    if (rawIncludeExpired === "true" || rawIncludeExpired === "1") {
      includeExpired = true;
    } else if (rawIncludeExpired === "false" || rawIncludeExpired === "0") {
      includeExpired = false;
    } else {
      sendJson(res, 400, { error: "include_expired must be true or false" });
      return true;
    }
  }
  const environmentParam = url.searchParams.get("environment");
  const branchParam = url.searchParams.get("branch");
  const environment = environmentParam !== null && environmentParam !== "" ? environmentParam : undefined;
  const branch = branchParam !== null && branchParam !== "" ? branchParam : undefined;
  sendJson(res, 200, daemon.listSessionCheckpoints(principal, { environment, branch, includeExpired }));
  return true;
}
