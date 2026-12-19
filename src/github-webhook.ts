// GitHub App installation webhook receiver (ENC-1023 P2-B): the
// X-Hub-Signature-256 HMAC is verified over the raw request body
// before any JSON parsing, and every effect is set-based so GitHub
// redelivery of the same delivery is a no-op in outcome. An
// installation binds only to a tenant that already registered it;
// unknown installations are acknowledged and never auto-bound.
import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeGitHubInstallationIdOrNull } from "./github-installations.js";
import type { EventStore } from "./store.js";

export interface GitHubWebhookOptions {
  /** Shared secret configured on the GitHub App (secret); unset fails closed. */
  webhookSecret?: string;
  now?: () => number;
}

type Store = Pick<EventStore,
  | "getTenantIdByGitHubInstallationId" | "updateGitHubInstallationAccount" | "setGitHubOAuthConnectionStatus"
  | "addGitHubInstallationRepositories" | "removeGitHubInstallationRepositories" | "clearGitHubInstallationRepositories">;

export type GitHubWebhookStatus = 200 | 401 | 503;

/** Constant-time check of `sha256=<hex>` against HMAC-SHA256(raw body). */
export function verifyGitHubWebhookSignature(secret: string, rawBody: Buffer, header: unknown): boolean {
  if (typeof header !== "string") return false;
  const match = /^sha256=([0-9a-f]{64})$/.exec(header);
  if (!match) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const presented = Buffer.from(match[1], "hex");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function repoFullNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const repo of value) {
    const fullName = (repo as { full_name?: unknown } | null)?.full_name;
    if (typeof fullName === "string" && fullName !== "") names.push(fullName);
  }
  return names;
}

function accountOf(installation: Record<string, unknown>): { login: string | null; id: string | null } {
  const account = installation.account as { login?: unknown; id?: unknown } | null | undefined;
  return {
    login: typeof account?.login === "string" && account.login !== "" ? account.login : null,
    id: normalizeGitHubInstallationIdOrNull(account?.id),
  };
}

/**
 * Verify, then act on one delivery. 503 when the secret is
 * unconfigured, 401 on any signature failure (zero writes either
 * way), 200 for every verified delivery, including no-ops.
 */
export function handleGitHubWebhook(
  store: Store, opts: GitHubWebhookOptions, rawBody: Buffer, signatureHeader: unknown, eventHeader: unknown,
): GitHubWebhookStatus {
  if (!opts.webhookSecret) return 503;
  if (!verifyGitHubWebhookSignature(opts.webhookSecret, rawBody, signatureHeader)) return 401;
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 200;
    payload = parsed as Record<string, unknown>;
  } catch { return 200; }
  const installation = payload.installation as Record<string, unknown> | null | undefined;
  const installationId = normalizeGitHubInstallationIdOrNull(installation?.id);
  if (installationId === null || typeof installation !== "object" || installation === null) return 200;
  const tenantId = store.getTenantIdByGitHubInstallationId(installationId);
  if (tenantId === null) return 200; // never auto-bind an unknown installation
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  const setStatus = (status: "connected" | "disconnected") => store.setGitHubOAuthConnectionStatus(tenantId, status, nowIso);
  if (eventHeader === "installation") {
    if (payload.action === "created") {
      const account = accountOf(installation);
      if (account.id !== null) store.updateGitHubInstallationAccount(tenantId, account.login, account.id);
      setStatus("connected");
    } else if (payload.action === "deleted") {
      // Keep the registration row (disconnected, repos dropped) so the
      // binding stays visible in the account summary; the OAuth gate
      // fails closed on the disconnected status.
      setStatus("disconnected");
      store.clearGitHubInstallationRepositories(tenantId);
    } else if (payload.action === "suspended") setStatus("disconnected");
    else if (payload.action === "unsuspended") setStatus("connected");
    return 200;
  }
  if (eventHeader === "installation_repositories") {
    // GitHub names the arrays repositories_added/_removed on this event
    // and `repositories` on others; accept every spelling, deduped by
    // the store's INSERT OR IGNORE / DELETE.
    if (payload.action === "added") {
      store.addGitHubInstallationRepositories(tenantId, installationId,
        [...repoFullNames(payload.repositories), ...repoFullNames(payload.repositories_added)]);
    } else if (payload.action === "removed") {
      store.removeGitHubInstallationRepositories(tenantId,
        [...repoFullNames(payload.repositories), ...repoFullNames(payload.repositories_removed)]);
    }
  }
  return 200;
}
