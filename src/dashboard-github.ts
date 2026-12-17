// Per-tenant GitHub App installation routes (ENC-808), extracted from
// the dashboard handler like the MCP token routes: read, register,
// and unregister the installation the caller's tenant mints under.
// The register/unregister routes are new mutating routes commissioned
// by ENC-808 (the owner's approval for this register flow, the same
// way ENC-807 commissioned the tenant vault routes). Tenant
// principals only; the operator stays config-only and the daemon
// answers its plain validation error. Verification failures reach
// the client as the daemon's one uniform message, never a GitHub
// status or body. The dashboard handler dispatches here with one
// call and falls through when this handler returns false.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Daemon, GitHubInstallationSummary } from "./daemon.js";
import { VaultValidationError } from "./vault.js";
import type { Principal } from "./principal.js";

export type DashboardSendJson = (res: ServerResponse, status: number, value: unknown) => void;
export type DashboardReadRequestBody = (
  req: IncomingMessage,
  res: ServerResponse,
  tooLargeMsg: string,
) => Promise<string | null>;
export type DashboardParseJsonObject = (
  body: string,
  res: ServerResponse,
  errorMessage: string,
) => Record<string, unknown> | null;

export interface DashboardGitHubRequest {
  daemon: Daemon;
  principal: Principal;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  sendJson: DashboardSendJson;
  readRequestBody: DashboardReadRequestBody;
  parseJsonObject: DashboardParseJsonObject;
}

function accountShape(summary: GitHubInstallationSummary): Record<string, unknown> {
  return {
    installationId: summary.installationId,
    accountLogin: summary.accountLogin,
    accountId: summary.accountId,
    registeredAt: summary.registeredAt,
  };
}

/** Returns true when the request was a GitHub installation route and was handled. */
export async function handleDashboardGitHub(request: DashboardGitHubRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, sendJson, readRequestBody, parseJsonObject } = request;

  if (req.method === "GET" && path === "/api/account/github-installation") {
    try {
      sendJson(res, 200, accountShape(daemon.getGitHubInstallationFor(principal)));
    } catch (err) {
      if (err instanceof VaultValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }
  if (req.method === "POST" && path === "/api/account/github-installation") {
    const body = await readRequestBody(req, res, "github installation body too large");
    if (body === null) return true;
    const parsed = parseJsonObject(body, res, "body must be JSON: {\"installationId\": \"...\"}");
    if (!parsed) return true;
    try {
      const registered = await daemon.registerGitHubInstallation(principal, parsed.installationId);
      sendJson(res, 201, accountShape(registered));
    } catch (err) {
      if (err instanceof VaultValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    return true;
  }
  if (req.method === "POST" && path === "/api/account/github-installation/unregister") {
    try {
      if (!daemon.unregisterGitHubInstallation(principal)) {
        sendJson(res, 404, { error: "no github app installation is registered" });
        return true;
      }
    } catch (err) {
      if (err instanceof VaultValidationError) {
        sendJson(res, 400, { error: err.message });
        return true;
      }
      throw err;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}
