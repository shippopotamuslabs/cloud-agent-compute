// Vault: daemon-held secrets, scoped per environment, pulled by sessions
// at runtime (design: GitHub App auth plan, 2026-12-06).
//
// Fly is the only secret store. Values arrive on the daemon as Fly secrets
// (environment variables) and never leave the daemon except through the
// authenticated pull endpoint in dashboard.ts. This module owns:
//
//  - the CAC_VAULT_ prefix convention. Only names carrying the prefix are
//    vault-eligible; the daemon's own working credentials (SPRITES_TOKEN,
//    CAC_CF_API_TOKEN, the dashboard and MCP passwords, ...) live outside
//    the prefix, so no scoping decision can ever assign them to a session.
//  - the bootstrap token shape and its on-guest location (see
//    vaultBootstrapPath for the delivery mechanism and its limits).
//  - GitHub App installation-token minting. The vault holds the app
//    private key (CAC_VAULT_GITHUB_APP_KEY); sessions receive only a
//    minted token scoped to one repository with contents + pull-requests
//    write, with a one-hour life set by GitHub.
//
// Nothing in this module logs. Callers must uphold the same rule: secret
// values and vault tokens never appear in logs, events, or error text.

import { createHash, createSign, randomBytes } from "node:crypto";
import { constants } from "node:crypto";

export const VAULT_PREFIX = "CAC_VAULT_";

/** The one vault secret with derived-value handling: pull returns a minted installation token, never this key. */
export const GITHUB_APP_KEY_SECRET = "CAC_VAULT_GITHUB_APP_KEY";

/**
 * Bootstrap tokens live for ten minutes from session creation: long enough
 * for the guest to boot and exchange, short enough that a token recovered
 * later from a snapshot or a stray copy is already dead.
 */
export const VAULT_BOOTSTRAP_TTL_MS = 10 * 60 * 1000;

const VAULT_NAME_RE = /^CAC_VAULT_[A-Z0-9][A-Z0-9_]*$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export class VaultValidationError extends Error {}
export class VaultAuthError extends Error {}

/** True when a name is vault-eligible: CAC_VAULT_ prefix, uppercase/digits/underscores. */
export function isVaultSecretName(name: unknown): name is string {
  return typeof name === "string" && VAULT_NAME_RE.test(name);
}

/**
 * Names of the vault secrets present in an environment map (the daemon's
 * process env in production). Names only: values are never returned here,
 * so this list is safe for the dashboard, the config print, and logs.
 */
export function listVaultSecretNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((k) => isVaultSecretName(k) && typeof env[k] === "string" && env[k] !== "")
    .sort();
}

export function isRepositorySlug(v: unknown): v is string {
  return typeof v === "string" && REPO_RE.test(v);
}

/** A fresh vault token: 256 bits, base64url. Shown to exactly one guest, once. */
export function newVaultToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Storage form of a vault token. Tokens carry 256 bits of entropy, so a
 * plain SHA-256 digest is a safe lookup key: the database holds digests
 * only, and a leaked database yields nothing presentable.
 */
export function hashVaultToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Where the bootstrap token lands inside the guest.
 *
 * Delivery mechanism (daemon.createSession): after the provider creates
 * the VM, the daemon writes the token through the provider's own file
 * channel (Sprites fs/write API, Fly Machines exec write, local fs
 * write). The write is a provider call, never a session exec, so the
 * token never appears in a tool-call command string and never enters
 * the session event log. The path is tmpfs (/dev/shm) on Linux guests,
 * so the token lives in RAM and never touches the guest's persistent
 * disk; the file mode is 0400. Sessions replaying an environment
 * script receive the file at the running transition, after the replay
 * writes and cleans up its own temp script; tool calls stay refused
 * until provisioning completes, so the token lands before the session
 * can act. The guest exchanges it once for a session credential
 * (POST /api/vault/exchange) and the daemon then shreds the file on a
 * best-effort basis; the token is dead after one exchange and after
 * VAULT_BOOTSTRAP_TTL_MS regardless.
 *
 * Limits, stated plainly:
 *  - The local provider has no separate guest: it writes the file to
 *    /dev/shm when the host has one (Linux), else the OS temp dir,
 *    always outside the session directory. Local sessions already run
 *    with host shell access and the local provider is disabled in
 *    service mode, so this widens nothing there.
 *  - Code running inside the guest during the exchange window can read
 *    the file. That is inherent to the managed-identity shape: the
 *    controls are the one-time exchange, the short TTL, narrow scoping,
 *    and revocation when the session stops.
 */
export function vaultBootstrapPath(sessionId: string): string {
  return `/dev/shm/.cac-vault-${sessionId}`;
}

function base64urlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** PEMs delivered through secret stores often carry literal "\n" escapes; restore real newlines. */
export function normalizePem(pem: string): string {
  return pem.includes("\\n") ? pem.replaceAll("\\n", "\n") : pem;
}

/**
 * Signs a GitHub App JWT (RS256, ten-minute life, issued-at backdated one
 * minute for clock skew, per GitHub's guidance). The key is used in
 * memory only and never leaves this process.
 */
export function signGitHubAppJwt(appId: string, privateKeyPem: string, nowMs: number = Date.now()): string {
  const nowSec = Math.floor(nowMs / 1000);
  const header = base64urlJson({ alg: "RS256", typ: "JWT" });
  const payload = base64urlJson({ iat: nowSec - 60, exp: nowSec + 600, iss: appId });
  const data = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256")
    .update(data)
    .sign({ key: normalizePem(privateKeyPem), padding: constants.RSA_PKCS1_PADDING })
    .toString("base64url");
  return `${data}.${signature}`;
}

export interface GitHubMintResult {
  token: string;
  expires_at: string;
  repository: string;
}

export interface GitHubMinterOptions {
  appId: string;
  installationId: string;
  privateKeyPem: string;
  /** Defaults to https://api.github.com; tests point it at a local fake. */
  apiUrl?: string;
  /** Fetch override for tests (a fake, never a mock of the daemon itself). */
  fetchFn?: typeof fetch;
}

/**
 * Mints GitHub App installation tokens scoped to a single repository.
 * Each mint performs two GitHub calls with the app JWT: resolve the
 * repository id, then create an installation access token restricted to
 * that id with contents + pull-requests write. GitHub sets the token
 * life (one hour). Error messages carry HTTP status only.
 */
export class GitHubAppMinter {
  private appId: string;
  private installationId: string;
  private privateKeyPem: string;
  private apiUrl: string;
  private fetchFn: typeof fetch;

  constructor(opts: GitHubMinterOptions) {
    this.appId = opts.appId;
    this.installationId = opts.installationId;
    this.privateKeyPem = opts.privateKeyPem;
    this.apiUrl = (opts.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  async mintRepoToken(repository: string): Promise<GitHubMintResult> {
    if (!isRepositorySlug(repository)) {
      throw new VaultValidationError(`invalid repository slug: ${repository}`);
    }
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    const headers = {
      authorization: `Bearer ${jwt}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "content-type": "application/json",
    };

    const repoRes = await this.fetchFn(`${this.apiUrl}/repos/${repository}`, { headers });
    if (repoRes.status !== 200) {
      throw new Error(`github repository lookup failed: HTTP ${repoRes.status}`);
    }
    const repoBody = (await repoRes.json()) as { id?: unknown };
    if (typeof repoBody.id !== "number") {
      throw new Error("github repository lookup returned no id");
    }

    const tokenRes = await this.fetchFn(
      `${this.apiUrl}/app/installations/${encodeURIComponent(this.installationId)}/access_tokens`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          repository_ids: [repoBody.id],
          permissions: { contents: "write", pull_requests: "write" },
        }),
      },
    );
    if (tokenRes.status !== 201) {
      throw new Error(`github installation token mint failed: HTTP ${tokenRes.status}`);
    }
    const tokenBody = (await tokenRes.json()) as { token?: unknown; expires_at?: unknown };
    if (typeof tokenBody.token !== "string" || typeof tokenBody.expires_at !== "string") {
      throw new Error("github installation token mint returned an unexpected shape");
    }
    return { token: tokenBody.token, expires_at: tokenBody.expires_at, repository };
  }
}

/** One secret a session asked for that the daemon cannot serve, with the reason (shapes only, never values). */
export interface VaultUnavailable {
  name: string;
  reason: string;
}

export interface VaultPullResult {
  session_id: string;
  environment: string;
  /** Plain vault values by secret name. The GitHub app key never appears here. */
  secrets: Record<string, string>;
  /** Minted when the GitHub app key is bound to the session's environment and a repository resolves. */
  github_installation_token: GitHubMintResult | null;
  unavailable: VaultUnavailable[];
}
