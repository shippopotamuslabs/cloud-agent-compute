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

import { createCipheriv, createDecipheriv, createHash, createSign, randomBytes } from "node:crypto";
import { constants } from "node:crypto";
import { isTenantAccount, type Principal } from "./principal.js";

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

export const VAULT_UNLOCK_TENANT_ONLY = "vault unlock is tenant-only";
export const VAULT_CIPHERTEXT_TENANT_ONLY = "vault ciphertext upload is tenant-only";

/**
 * Single-source tenant-account guard shared by dashboard pre-checks
 * and daemon vault methods (ENC-1127). Accepts tenant and dashboard
 * operator principals; rejects break-glass with VaultValidationError.
 */
export function assertTenantAccountForVault(principal: Principal, message: string): string {
  if (!isTenantAccount(principal)) {
    throw new VaultValidationError(message);
  }
  return principal.tenantId;
}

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
 * channel (Sprites exec-channel write, Fly Machines exec write, local
 * fs write). The write is a provider call, never a session-agent tool
 * call, so the token never appears in a tool-call command string and
 * never enters the session event log. On Sprites the token does
 * transit inside the exec command itself, base64-encoded: the Sprites
 * exec API carries the command in the request URL, and the command is
 * visible in the guest argv during delivery. That exposure is accepted
 * on three grounds: the token is one-time-use with a 10-minute TTL
 * (below), the exec API offers no body channel to carry it in instead
 * (the fs/write API it replaced writes root-owned files on Sprites 2,
 * which the exec user cannot read at all — ENC-1125), and Fly is the
 * trusted operator of the guest itself. If a body-carried exec input
 * reaches the Sprites API, this file's delivery should move to it.
 * The path is tmpfs (/dev/shm) on Linux guests,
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
  const iat = nowSec - 60;
  const payload = base64urlJson({ iat, exp: iat + 600, iss: appId });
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

/**
 * Shared GitHub API setup for the minter and the installation
 * verifier: one place encodes the apiUrl trailing-slash
 * normalization, the fetch default, and the GitHub API header shape.
 */
export function normalizeGitHubApiUrl(apiUrl?: string): string {
  return (apiUrl ?? "https://api.github.com").replace(/\/$/, "");
}

export function resolveGitHubFetchFn(fetchFn?: typeof fetch): typeof fetch {
  return fetchFn ?? fetch;
}

export function githubApiHeaders(bearerToken: string, opts?: { jsonContentType?: boolean }): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: "Bearer " + bearerToken,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (opts?.jsonContentType) headers["content-type"] = "application/json";
  return headers;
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
 * An app JWT identifies the app itself and cannot read repository
 * resources (GitHub answers 401), and the token-create endpoint takes
 * repository ids, not slugs, so each mint performs three calls:
 *   1. app JWT -> installation token with the target permissions and
 *      no repository restriction (GitHub scopes it to every repository
 *      the installation covers);
 *   2. that token -> resolve the repository id from its slug;
 *   3. app JWT -> a second installation token restricted to that one
 *      repository id with contents + pull-requests write.
 * Only the narrowed token from step 3 is returned. GitHub sets the
 * token life (one hour). Error messages carry HTTP status only.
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
    this.apiUrl = normalizeGitHubApiUrl(opts.apiUrl);
    this.fetchFn = resolveGitHubFetchFn(opts.fetchFn);
  }

  async mintRepoToken(
    repository: string,
    permissions: Record<string, string> = { contents: "write", pull_requests: "write" },
  ): Promise<GitHubMintResult> {
    if (!isRepositorySlug(repository)) {
      throw new VaultValidationError(`invalid repository slug: ${String(repository)}`);
    }
    const jwt = signGitHubAppJwt(this.appId, this.privateKeyPem);
    const jwtHeaders = githubApiHeaders(jwt, { jsonContentType: true });

    // Step 1: an installation token without a repository restriction.
    // The app JWT alone cannot resolve the repository id (step 2 needs
    // an installation token), and token creation needs the numeric id.
    const broad = await this.createInstallationToken(jwtHeaders, { permissions });

    // Step 2: resolve the repository id with the broad token.
    const repoRes = await this.fetchFn(`${this.apiUrl}/repos/${repository}`, {
      headers: githubApiHeaders(broad.token),
    });
    if (repoRes.status !== 200) {
      throw new Error(`github repository lookup failed: HTTP ${repoRes.status}`);
    }
    const repoBody = (await repoRes.json()) as { id?: unknown };
    if (typeof repoBody.id !== "number") {
      throw new Error("github repository lookup returned no id");
    }

    // Step 3: the narrowed token, restricted to the one repository.
    const narrowed = await this.createInstallationToken(jwtHeaders, {
      repository_ids: [repoBody.id],
      permissions,
    });
    return { token: narrowed.token, expires_at: narrowed.expires_at, repository };
  }

  /** POST /app/installations/{id}/access_tokens with the app JWT. Error messages carry HTTP status only. */
  private async createInstallationToken(
    jwtHeaders: Record<string, string>,
    body: Record<string, unknown>,
  ): Promise<{ token: string; expires_at: string }> {
    const res = await this.fetchFn(
      `${this.apiUrl}/app/installations/${encodeURIComponent(this.installationId)}/access_tokens`,
      { method: "POST", headers: jwtHeaders, body: JSON.stringify(body) },
    );
    if (res.status !== 201) {
      throw new Error(`github installation token mint failed: HTTP ${res.status}`);
    }
    const parsed = (await res.json()) as { token?: unknown; expires_at?: unknown };
    if (typeof parsed.token !== "string" || typeof parsed.expires_at !== "string") {
      throw new Error("github installation token mint returned an unexpected shape");
    }
    return { token: parsed.token, expires_at: parsed.expires_at };
  }

}

export interface VerifiedGitHubInstallation {
  installationId: string;
  accountLogin: string | null;
  accountId: string;
}

/**
 * Verify one GitHub App installation exists for this App (ENC-808):
 * GET /app/installations/{id} with an app JWT. Returns the verified
 * account shape the store keeps. Non-200, suspended, and malformed
 * responses throw status-only errors with no response-body echo; the
 * caller maps every failure to one uniform message, so this lookup
 * is never an existence oracle for another tenant's installation.
 */
export async function verifyGitHubInstallation(
  opts: { appId: string; privateKeyPem: string; apiUrl?: string; fetchFn?: typeof fetch },
  installationId: string,
): Promise<VerifiedGitHubInstallation> {
  const apiUrl = normalizeGitHubApiUrl(opts.apiUrl);
  const fetchFn = resolveGitHubFetchFn(opts.fetchFn);
  const jwt = signGitHubAppJwt(opts.appId, opts.privateKeyPem);
  const res = await fetchFn(`${apiUrl}/app/installations/${encodeURIComponent(installationId)}`, {
    headers: githubApiHeaders(jwt),
  });
  if (res.status !== 200) {
    throw new Error(`github installation lookup failed: HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    id?: unknown;
    suspended_at?: unknown;
    account?: { login?: unknown; id?: unknown } | null;
  };
  if (body.suspended_at !== null && body.suspended_at !== undefined) {
    throw new Error("github installation lookup failed: installation suspended");
  }
  const accountIdRaw = body.account?.id;
  if (accountIdRaw === undefined || accountIdRaw === null) {
    throw new Error("github installation lookup returned an unexpected shape");
  }
  const loginRaw = body.account?.login;
  return {
    installationId: typeof body.id === "number" || typeof body.id === "string" ? String(body.id) : installationId,
    accountLogin: typeof loginRaw === "string" ? loginRaw : null,
    accountId: String(accountIdRaw),
  };
}

/**
 * Resolve this app's slug via GET /app with an app JWT (ENC-1338).
 * GET /apps/{app_id} rejects app JWTs live, so the authenticated-app
 * endpoint is the slug source. Every failure (unparsable key,
 * transport, non-200, malformed shape) throws the one uniform
 * message: callers surface it to tenants, so no upstream status or
 * detail reaches the client. The abort deadline covers the headers
 * and the body read alike.
 */
export async function resolveGitHubAppSlug(
  opts: { appId: string; privateKeyPem: string; apiUrl?: string; fetchFn?: typeof fetch; nowMs?: number },
): Promise<string> {
  const apiUrl = normalizeGitHubApiUrl(opts.apiUrl);
  const fetchFn = resolveGitHubFetchFn(opts.fetchFn);
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const jwt = signGitHubAppJwt(opts.appId, opts.privateKeyPem, opts.nowMs);
    const res = await fetchFn(`${apiUrl}/app`, { signal: controller.signal, headers: githubApiHeaders(jwt) });
    if (res.status !== 200) throw new Error("github app lookup failed");
    const body = (await res.json()) as { slug?: unknown };
    if (typeof body.slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(body.slug)) throw new Error("github app lookup failed");
    return body.slug;
  } catch {
    throw new VaultValidationError("github app lookup failed");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * AAD for per-tenant ciphertext (ENC-807), byte-compatible with the
 * Enclave client's format: AES-256-GCM over iv(12) || ciphertext ||
 * tag(16), bound to the client-side alias. Exported so tests pin it.
 */
export function vaultSecretAad(alias: string): Buffer {
  return Buffer.from(`ApiKeyManager|api_key_value|${alias}`, "utf8");
}

/** Encrypt one secret in the tenant-vault format: iv(12) || ciphertext || tag(16), AAD-bound alias. */
export function encryptTenantSecret(dek: Buffer, plaintext: string, alias: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dek, iv);
  cipher.setAAD(vaultSecretAad(alias));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

/**
 * Decrypt one tenant vault ciphertext with the tenant DEK (raw 32-byte
 * key the client holds after unlock). Tries the AAD form first, then
 * the legacy null-AAD form, matching Enclave's dual-read. Throws a
 * plain error on failure; messages carry no key or ciphertext material.
 */
export function decryptTenantSecret(dek: Buffer, bytes: Buffer, alias: string): string {
  if (!Buffer.isBuffer(dek) || dek.length !== 32) {
    throw new Error("secret could not be decrypted");
  }
  if (!Buffer.isBuffer(bytes) || bytes.length < 28) {
    throw new Error("secret could not be decrypted");
  }
  const iv = bytes.subarray(0, 12);
  const tag = bytes.subarray(bytes.length - 16);
  const ciphertext = bytes.subarray(12, bytes.length - 16);
  const attempts: Array<Buffer | null> = [vaultSecretAad(alias), null];
  for (const aad of attempts) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", dek, iv);
      if (aad) decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
      // fall through to the legacy form, then fail plainly
    }
  }
  throw new Error("secret could not be decrypted");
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
