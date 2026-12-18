// Environment creation route (ENC-1013), extracted from the dashboard
// handler like the GitHub installation, MCP token, and admin routes:
// starts a setup session for a named environment, optionally binding
// one GitHub repo. Repo validation (slug shape, connected GitHub,
// accessibility) runs in the daemon before any VM spend and answers
// plain 400s; the clone itself runs in the setup session workdir. The
// dashboard handler dispatches here with one call and falls through
// when this handler returns false.

import { RepoBindingValidationError } from "./repo-binding.js";
import { VaultValidationError } from "./vault.js";
import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";

export type { DashboardParseJsonObject, DashboardReadRequestBody, DashboardSendJson } from "./dashboard-handler-types.js";
export type DashboardEnvironmentsRequest = DashboardHandlerRequest;

/**
 * Explicit status mapping for a failed environment creation: repo and
 * vault validation errors are plain 400s, an unknown environment is a
 * 404, and every other failure answers 400 with the plain message.
 */
function statusForEnvironmentCreateError(err: unknown, msg: string): number {
  if (err instanceof RepoBindingValidationError || err instanceof VaultValidationError) return 400;
  if (msg.startsWith("unknown environment")) return 404;
  return 400;
}

/** Returns true when the request was the environment creation route and was handled. */
export async function handleDashboardEnvironments(request: DashboardEnvironmentsRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, sendJson, readRequestBody, parseJsonObject } = request;

  if (req.method === "POST" && path === "/api/environments") {
    const body = await readRequestBody(req, res, "environment create body too large");
    if (body === null) return true;
    const parsed = parseJsonObject(body, res, 'body must be JSON: {"environment": "..."}');
    if (!parsed) return true;
    const envName = typeof parsed.environment === "string" ? parsed.environment : typeof parsed.name === "string" ? parsed.name : "";
    if (!envName) {
      sendJson(res, 400, { error: "environment name is required" });
      return true;
    }
    try {
      const result = await daemon.startSetupSession({
        environment: envName,
        provider: typeof parsed.provider === "string" ? parsed.provider : undefined,
        repo: parsed.repo,
        principal,
      });
      sendJson(res, 201, { ok: true, ...result });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, statusForEnvironmentCreateError(err, msg), { error: msg });
    }
    return true;
  }
  return false;
}
