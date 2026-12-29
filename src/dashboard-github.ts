// Per-tenant GitHub App installation routes (ENC-808), extracted from
// the dashboard handler like the MCP token routes: read, register,
// and unregister the installation the caller's tenant mints under.
// The register/unregister routes are new mutating routes commissioned
// by ENC-808 (the owner's approval for this register flow, the same
// way ENC-807 commissioned the tenant vault routes). Tenant and
// dashboard operator principals use these routes (ENC-1087, ENC-1127);
// break-glass principals get the daemon's plain validation error.
// Verification failures reach the client as the daemon's one uniform
// message, never a GitHub status or body. The dashboard handler
// dispatches here with one call and falls through when this handler
// returns false.

import type { IncomingMessage, ServerResponse } from "node:http";
import { describeGitHubOAuthCallbackError, type GitHubOAuthCallbackFailureReason } from "./github-oauth.js";
import { VaultValidationError } from "./vault.js";
import { readRawRequestBody, type DashboardHandlerRequest } from "./dashboard-handler-types.js";

export type { DashboardParseJsonObject, DashboardReadRequestBody, DashboardSendJson } from "./dashboard-handler-types.js";
export type DashboardGitHubRequest = DashboardHandlerRequest;

/**
 * Run one route body, mapping VaultValidationError to the uniform
 * 400 {error} response every GitHub installation route shares.
 * Other errors propagate as before.
 */
async function withVaultValidation(request: DashboardHandlerRequest, action: () => void | Promise<void>): Promise<true> {
  const { res, sendJson } = request;
  try {
    await action();
  } catch (err) {
    if (err instanceof VaultValidationError) {
      sendJson(res, 400, { error: err.message });
      return true;
    }
    throw err;
  }
  return true;
}

/** Returns true when the request was a GitHub installation route and was handled. */
export async function handleDashboardGitHub(request: DashboardGitHubRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, sendJson, readRequestBody, parseJsonObject } = request;

  if (req.method === "GET" && path === "/api/account/github-installation") {
    // GitHubInstallationSummary already has exactly the documented
    // response shape, so it is sent directly.
    return withVaultValidation(request, () => {
      sendJson(res, 200, daemon.getGitHubInstallationFor(principal));
    });
  }
  if (req.method === "POST" && path === "/api/account/github-installation") {
    const body = await readRequestBody(req, res, "github installation body too large");
    if (body === null) return true;
    const parsed = parseJsonObject(body, res, "body must be JSON: {\"installationId\": \"...\"}");
    if (!parsed) return true;
    return withVaultValidation(request, async () => {
      sendJson(res, 201, await daemon.registerGitHubInstallation(principal, parsed.installationId));
    });
  }
  if (req.method === "POST" && path === "/api/account/github/connect") {
    return withVaultValidation(request, async () => {
      sendJson(res, 201, { url: await daemon.createGitHubConnectUrl(principal) });
    });
  }
  if (req.method === "POST" && path === "/api/account/github-installation/unregister") {
    return withVaultValidation(request, () => {
      if (!daemon.unregisterGitHubInstallation(principal)) {
        sendJson(res, 404, { error: "no github app installation is registered" });
        return;
      }
      sendJson(res, 200, { ok: true });
    });
  }
  return false;
}

/**
 * Unauthenticated GitHub App webhook (ENC-1023 P2-B): the raw body is
 * collected untouched so the HMAC verifies over the exact bytes
 * GitHub sent. Generic bodies only; the status carries the outcome
 * (200 ack incl. no-ops, 401 bad signature, 503 unconfigured).
 */
export async function handleGitHubWebhookRoute(daemon: DashboardGitHubRequest["daemon"], req: IncomingMessage, res: ServerResponse): Promise<void> {
  const reply = (status: number, body: string) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  };
  const rawBody = await readRawRequestBody(req, 1_000_000);
  if (rawBody === null) return reply(401, '{"error":"unauthorized"}');
  const status = daemon.handleGitHubWebhook({ rawBody, signature: req.headers["x-hub-signature-256"], event: req.headers["x-github-event"], delivery: req.headers["x-github-delivery"] });
  reply(status, status === 200 ? '{"ok":true}' : status === 401 ? '{"error":"unauthorized"}' : '{"error":"service unavailable"}');
}

/** Unauthenticated OAuth callback (ENC-1023): uniform static pages, no tokens/ids. */
export async function handleGitHubOAuthCallbackRoute(daemon: DashboardGitHubRequest["daemon"], res: ServerResponse, url: URL): Promise<void> {
  const succeed = () => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end("<!doctype html><title>GitHub connected</title><p>GitHub is connected. You can close this tab.</p>");
  };
  const failPage = (reason: GitHubOAuthCallbackFailureReason) => {
    res.writeHead(400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<!doctype html><title>GitHub connection</title><p>GitHub connection could not be completed. Start the connection again from your account page.</p><p>Reference: ${reason}</p>`);
  };
  try {
    await daemon.handleGitHubOAuthCallback({ code: url.searchParams.get("code"), state: url.searchParams.get("state"), installationId: url.searchParams.get("installation_id") });
    succeed();
  } catch (err) {
    // ENC-1145 diagnostics: one structured line per failure naming the
    // branch reason (fallback `unexpected` for throws outside the coded
    // branches, so a screenshot still identifies the failure). Only the
    // reason code, the already-verified tenant id, the installation id,
    // and the timestamp are logged: never the code, state, or tokens.
    const { reason, tenantId, installationId } = describeGitHubOAuthCallbackError(err);
    process.stderr.write(`[cac] github oauth callback failed reason=${reason} tenant=${JSON.stringify(tenantId)} installation=${JSON.stringify(installationId)} ts=${new Date().toISOString()}\n`);
    failPage(reason);
  }
}
