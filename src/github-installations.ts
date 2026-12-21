// Per-tenant GitHub App installations (ENC-808): registration domain
// logic, mirroring mcp-tokens.ts with the Daemon keeping thin
// delegating methods.
//
// ---- per-tenant GitHub App installations (ENC-808) ----
// Registration, read-back, and unregister are tenant-account surfaces
// (tenant and Firebase dashboard operator principals, both carrying
// uid === tenantId) with one plain error for break-glass principals;
// the operator tenant's own tenant principal uses them like any other
// tenant (ENC-1087, ENC-1127: extra operator permissions govern admin
// surfaces only and never disable tenant features). Registration
// verifies the installation against GitHub with the app JWT; every
// verification failure (not found, suspended, already registered,
// or the operator's config id) answers the same uniform message,
// so the surface is no oracle for installation existence or
// ownership. v1 verifies existence for this App only; the strong
// setup-redirect ownership proof is a named follow-up.

import { isOwnerBreakglass, type Principal } from "./principal.js";
import type { EventStore, GitHubOAuthConnectionRecord } from "./store.js";
import { VaultValidationError, verifyGitHubInstallation } from "./vault.js";

/** Account-surface shape for one tenant's GitHub App installation (ENC-808). */
export interface GitHubInstallationSummary {
  installationId: string | null;
  accountLogin: string | null;
  accountId: string | null;
  registeredAt: string | null;
  /** Webhook-tracked repositories for the installation, sorted (ENC-1023 P2-B). */
  repositories: string[];
  /** OAuth connection live (or a manual registration with no connection row). */
  connected: boolean;
}

export type GitHubInstallationStore = Pick<
  EventStore,
  | "getGitHubInstallation" | "registerGitHubInstallation" | "unregisterGitHubInstallation" | "isGitHubInstallationTaken"
  | "getGitHubOAuthConnection" | "listGitHubInstallationRepositories"
>;

/** Everything registration needs besides the store and the caller. */
export interface GitHubInstallationOptions {
  /** Tenant owning the config installation; only that tenant may register/connect the config id. Absent: nobody may (fail-safe). */
  operatorTenantId?: string;
  /** The operator's config installation id, rejected through the same normalization as caller input. */
  configInstallationId?: string;
  appId?: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
  /** The app private key from the vault env; never logged. */
  privateKeyPem?: string;
}

const UNIFORM_FAILURE = "github app installation could not be verified";
const TENANT_ONLY = "github installation registration is tenant-only";

/**
 * The one tenant-account predicate for GitHub registration/connect
 * surfaces (ENC-1127). Accepts both "tenant" and Firebase dashboard
 * "operator" principals (both have tenantId === uid by construction);
 * rejects legacy owner break-glass principals.
 */
export function isGitHubTenantPrincipal(
  principal: Principal,
): principal is Extract<Principal, { kind: "tenant" | "operator" }> {
  return !isOwnerBreakglass(principal);
}

/** Tenant-account guard for GitHub surfaces; returns the caller's tenant id. */
export function assertGitHubTenantPrincipal(principal: Principal): string {
  if (!isGitHubTenantPrincipal(principal)) throw new VaultValidationError(TENANT_ONLY);
  return principal.tenantId;
}

/**
 * The one synchronous live-connection rule (ENC-1023 P2-B): the
 * connection row says connected AND names the tenant's registered
 * installation. The OAuth gate layers its async fresh-token check on
 * top of this predicate; the account summary reads it directly.
 */
export function isLiveGitHubConnection(conn: GitHubOAuthConnectionRecord | null, installationId: string | null | undefined): boolean {
  return conn !== null && conn.status === "connected" && conn.installationId === installationId;
}

/**
 * Non-throwing normalization shared by caller input and the config
 * installation id comparison: a positive safe integer or a digit
 * string (leading zeros stripped) normalizes to its digit string;
 * anything else is null.
 */
export function normalizeGitHubInstallationIdOrNull(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const normalized = value.replace(/^0+/, "");
    if (normalized !== "") return normalized;
  }
  return null;
}

function normalizeGitHubInstallationId(value: unknown): string {
  const normalized = normalizeGitHubInstallationIdOrNull(value);
  if (normalized !== null) return normalized;
  throw new VaultValidationError("github app installation id must be a positive integer");
}

/** The caller's registered installation, or all-null fields when none. */
export function getGitHubInstallationFor(
  store: GitHubInstallationStore,
  principal: Principal,
): GitHubInstallationSummary {
  const tenantId = assertGitHubTenantPrincipal(principal);
  const row = store.getGitHubInstallation(tenantId);
  if (!row) {
    return { installationId: null, accountLogin: null, accountId: null, registeredAt: null, repositories: [], connected: false };
  }
  // Connected follows the OAuth gate: with a connection row the live
  // predicate decides; a manual-only registration (no row) needs no
  // connect step, so it reports connected.
  const conn = store.getGitHubOAuthConnection(tenantId);
  return {
    installationId: row.installationId,
    accountLogin: row.accountLogin,
    accountId: row.accountId,
    registeredAt: row.createdAt,
    repositories: store.listGitHubInstallationRepositories(tenantId),
    connected: conn === null ? true : isLiveGitHubConnection(conn, row.installationId),
  };
}

/**
 * Register the GitHub App installation the caller's tenant will
 * mint under. Tenant and dashboard operator principals (ENC-1087,
 * ENC-1127); break-glass principals stay rejected.
 * The app key stays in the caller's vault env and is never logged.
 */
export async function registerGitHubInstallation(
  store: GitHubInstallationStore,
  opts: GitHubInstallationOptions,
  principal: Principal,
  installationId: unknown,
): Promise<GitHubInstallationSummary> {
  const tenantId = assertGitHubTenantPrincipal(principal);
  const uniform = UNIFORM_FAILURE;
  const id = normalizeGitHubInstallationId(installationId);
  const configInstallationId = normalizeGitHubInstallationIdOrNull(opts.configInstallationId);
  if (configInstallationId !== null && id === configInstallationId && tenantId !== opts.operatorTenantId) {
    throw new VaultValidationError(uniform);
  }
  if (store.getGitHubInstallation(tenantId) || store.isGitHubInstallationTaken(id)) {
    throw new VaultValidationError(uniform);
  }
  const key = opts.privateKeyPem;
  if (!opts.appId || typeof key !== "string" || key === "") {
    throw new VaultValidationError("github app minting is not configured on the daemon");
  }
  let verified;
  try {
    verified = await verifyGitHubInstallation(
      { appId: opts.appId, privateKeyPem: key, apiUrl: opts.apiUrl, fetchFn: opts.fetchFn },
      id,
    );
  } catch {
    throw new VaultValidationError(uniform);
  }
  const createdAt = new Date().toISOString();
  const stored = store.registerGitHubInstallation(tenantId, {
    installationId: verified.installationId,
    accountLogin: verified.accountLogin,
    accountId: verified.accountId,
    createdAt,
  });
  if (!stored) throw new VaultValidationError(uniform);
  return getGitHubInstallationFor(store, principal);
}

/** Remove the caller's registration. True only when a row was removed. */
export function unregisterGitHubInstallation(
  store: GitHubInstallationStore,
  principal: Principal,
): boolean {
  return store.unregisterGitHubInstallation(assertGitHubTenantPrincipal(principal));
}
