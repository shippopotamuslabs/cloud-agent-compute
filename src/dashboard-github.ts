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
import { VaultValidationError } from "./vault.js";
import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";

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
    return withVaultValidation(request, () => {
      sendJson(res, 201, { url: daemon.createGitHubConnectUrl(principal) });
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
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 1_000_000) break;
    chunks.push(buf);
  }
  const reply = (status: number, body: string) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  };
  if (size > 1_000_000) return reply(401, '{"error":"unauthorized"}');
  const status = daemon.handleGitHubWebhook({ rawBody: Buffer.concat(chunks), signature: req.headers["x-hub-signature-256"], event: req.headers["x-github-event"] });
  reply(status, status === 200 ? '{"ok":true}' : status === 401 ? '{"error":"unauthorized"}' : '{"error":"service unavailable"}');
}

/** Unauthenticated OAuth callback (ENC-1023): uniform static pages, no tokens/ids. */
export async function handleGitHubOAuthCallbackRoute(daemon: DashboardGitHubRequest["daemon"], res: ServerResponse, url: URL): Promise<void> {
  const done = (ok: boolean) => {
    res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(ok ? "<!doctype html><title>GitHub connected</title><p>GitHub is connected. You can close this tab.</p>" : "<!doctype html><title>GitHub connection</title><p>GitHub connection could not be completed. Start the connection again from your account page.</p>");
  };
  try {
    await daemon.handleGitHubOAuthCallback({ code: url.searchParams.get("code"), state: url.searchParams.get("state"), installationId: url.searchParams.get("installation_id") });
    done(true);
  } catch { done(false); }
}
