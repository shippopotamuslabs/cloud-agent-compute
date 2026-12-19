// GitHub App installation webhook receiver (ENC-1023 P2-B): the
// X-Hub-Signature-256 HMAC is verified over the raw request body
// before any JSON parsing; verified delivery ids are recorded so a
// redelivery (same X-GitHub-Delivery) applies no effects twice, and
// every effect is set-based besides. An installation binds only to a
// tenant that already registered it; unknown installations are
// acknowledged and never auto-bound.
import { normalizeGitHubInstallationIdOrNull } from "./github-installations.js";
import type { EventStore } from "./store.js";
import { verifyHmacSha256Hex } from "./wake.js";

const DELIVERY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface GitHubWebhookOptions {
  /** Shared secret configured on the GitHub App (secret); unset fails closed. */
  webhookSecret?: string;
  now?: () => number;
}

type Store = Pick<EventStore,
  | "getTenantIdByGitHubInstallationId" | "updateGitHubInstallationAccount" | "setGitHubOAuthConnectionStatus"
  | "putGitHubOAuthConnection" | "getGitHubOAuthConnection"
  | "addGitHubInstallationRepositories" | "removeGitHubInstallationRepositories" | "clearGitHubInstallationRepositories"
  | "hasGitHubWebhookDelivery" | "recordGitHubWebhookDelivery">;

export type GitHubWebhookStatus = 200 | 401 | 503;

/** Header shape (strict) plus the shared constant-time HMAC verify. */
export function verifyGitHubWebhookSignature(secret: string, rawBody: Buffer, header: unknown): boolean {
  if (typeof header !== "string" || !/^sha256=[0-9a-f]{64}$/.test(header)) return false;
  return verifyHmacSha256Hex(secret, rawBody, header);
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
  store: Store, opts: GitHubWebhookOptions, rawBody: Buffer, signatureHeader: unknown, eventHeader: unknown, deliveryId?: unknown,
): GitHubWebhookStatus {
  if (!opts.webhookSecret) return 503;
  if (!verifyGitHubWebhookSignature(opts.webhookSecret, rawBody, signatureHeader)) return 401;
  // Dedupe verified deliveries by id before any effect: an immediate
  // or delayed redelivery acks without re-applying stale effects.
  // Unverified deliveries are never recorded.
  if (typeof deliveryId === "string" && deliveryId !== "") {
    if (store.hasGitHubWebhookDelivery(deliveryId)) return 200;
    const now = (opts.now ?? Date.now)();
    store.recordGitHubWebhookDelivery(deliveryId, new Date(now).toISOString(), new Date(now - DELIVERY_RETENTION_MS).toISOString());
  }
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
  // Disconnects upsert: a manual-only tenant has no connection row to
  // UPDATE, and the disconnect must still be recorded for the summary
  // and the gate. Connects stay UPDATE-only (existing rows only).
  const setStatus = (status: "connected" | "disconnected") => {
    if (status === "disconnected") {
      const login = accountOf(installation).login ?? store.getGitHubOAuthConnection(tenantId)?.login ?? null;
      store.putGitHubOAuthConnection(tenantId, installationId, login, status, nowIso);
    } else store.setGitHubOAuthConnectionStatus(tenantId, status, nowIso);
  };
  if (eventHeader === "installation") {
    if (payload.action === "created") {
      const account = accountOf(installation);
      if (account.id !== null) store.updateGitHubInstallationAccount(tenantId, account.login, account.id);
      setStatus("connected");
      // Seed the install-time selected repository set, when carried.
      store.addGitHubInstallationRepositories(tenantId, [...repoFullNames(payload.repositories), ...repoFullNames(installation.repositories)]);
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
      store.addGitHubInstallationRepositories(tenantId,
        [...repoFullNames(payload.repositories), ...repoFullNames(payload.repositories_added)]);
    } else if (payload.action === "removed") {
      store.removeGitHubInstallationRepositories(tenantId,
        [...repoFullNames(payload.repositories), ...repoFullNames(payload.repositories_removed)]);
    }
  }
  return 200;
}
