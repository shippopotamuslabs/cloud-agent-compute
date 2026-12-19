// GitHub App OAuth connect flow (ENC-1023 P2-A): signed single-use state
// is verified and consumed before any code exchange; tokens are stored
// encrypted in the tenant vault and exist only in memory at pull time.
// The manual installation route (ENC-808) stays the fallback.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { isTenantPrincipal, type Principal } from "./principal.js";
import type { SecretManagerLike } from "./secret-manager.js";
import type { EventStore } from "./store.js";
import { VaultValidationError, vaultSecretAad, verifyGitHubInstallation } from "./vault.js";

export const GITHUB_OAUTH_TOKENS_SECRET = "CAC_VAULT_GITHUB_OAUTH_TOKENS";
export const GITHUB_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const FAIL = "github connection could not be completed";
const TENANT_ONLY = "github installation registration is tenant-only";
const REFRESH_MARGIN_MS = 60_000;

/** Raised when a tenant must reconnect; callers surface a fresh connect URL only. */
export class GitHubReconnectError extends Error {}

export interface GitHubOAuthOptions {
  operatorTenantId: string;
  configInstallationId?: string;
  appId?: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
  privateKeyPem?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthStateSecret?: string;
  oauthCallbackOrigin: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  now?: () => number;
}

export interface GitHubTokenBundle {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string | null;
}

type Store = Pick<EventStore, "putGitHubOAuthState" | "consumeGitHubOAuthState" | "getGitHubInstallation" | "isGitHubInstallationTaken" | "registerGitHubInstallation" | "putGitHubOAuthConnection" | "getGitHubOAuthConnection" | "setGitHubOAuthConnectionStatus">;

function assertTenant(principal: Principal, operatorTenantId: string): string {
  if (!isTenantPrincipal(principal) || principal.tenantId === operatorTenantId) throw new VaultValidationError(TENANT_ONLY);
  return principal.tenantId;
}
function assertConfigured(opts: GitHubOAuthOptions): void {
  if (!opts.oauthClientId || !opts.oauthClientSecret || !opts.oauthStateSecret) throw new VaultValidationError("github oauth is not configured on the daemon");
}
function signState(stateSecret: string, body: string): string {
  return createHmac("sha256", stateSecret).update(body, "utf8").digest("base64url");
}
function normalizeId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value.replace(/^0+/, "") || null;
  return null;
}

/** Mint a fresh connect URL for a tenant principal (operator stays config-only). */
export function createGitHubConnectUrl(store: Store, opts: GitHubOAuthOptions, principal: Principal): string {
  const tenantId = assertTenant(principal, opts.operatorTenantId);
  assertConfigured(opts);
  const now = (opts.now ?? Date.now)();
  const nonce = randomBytes(24).toString("base64url");
  const payload = { t: tenantId, n: nonce, e: now + GITHUB_OAUTH_STATE_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  store.putGitHubOAuthState(nonce, tenantId, new Date(payload.e).toISOString(), new Date(now).toISOString());
  const qs = new URLSearchParams({ client_id: opts.oauthClientId!, redirect_uri: `${opts.oauthCallbackOrigin.replace(/\/$/, "")}/auth/github/callback`, state: `${body}.${signState(opts.oauthStateSecret!, body)}` });
  return `${(opts.authorizeUrl ?? "https://github.com/login/oauth/authorize").replace(/\/$/, "")}?${qs.toString()}`;
}

/** Validate signature, expiry, and single-use consume; returns the bound tenant. Throws uniform. */
function verifyAndConsumeState(store: Store, opts: GitHubOAuthOptions, state: unknown): string {
  const fail = (): never => { throw new VaultValidationError(FAIL); };
  if (typeof state !== "string" || state === "") fail();
  const parts = (state as string).split(".");
  if (parts.length !== 2) fail();
  const expected = Buffer.from(signState(opts.oauthStateSecret!, parts[0]));
  const presented = Buffer.from(parts[1]);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) fail();
  let payload: { t?: unknown; n?: unknown; e?: unknown };
  try { payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { fail(); }
  const now = (opts.now ?? Date.now)();
  if (typeof payload!.t !== "string" || payload!.t === "" || typeof payload!.n !== "string" || typeof payload!.e !== "number" || payload!.e <= now) fail();
  const tenantId = store.consumeGitHubOAuthState(payload!.n as string, new Date(now).toISOString());
  if (tenantId === null || tenantId !== payload!.t) fail();
  return tenantId!;
}

function tokenKey(stateSecret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", stateSecret, "", "cac-github-oauth-tokens-v1", 32));
}

/** Encrypt a token bundle in the tenant-vault format (iv || ct || tag, AAD-bound). */
export function encryptGitHubOAuthTokens(stateSecret: string, bundle: GitHubTokenBundle): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", tokenKey(stateSecret), iv);
  cipher.setAAD(vaultSecretAad(GITHUB_OAUTH_TOKENS_SECRET));
  const ct = Buffer.concat([cipher.update(JSON.stringify(bundle), "utf8"), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

export function decryptGitHubOAuthTokens(stateSecret: string, bytes: Buffer): GitHubTokenBundle {
  const decipher = createDecipheriv("aes-256-gcm", tokenKey(stateSecret), bytes.subarray(0, 12));
  decipher.setAAD(vaultSecretAad(GITHUB_OAUTH_TOKENS_SECRET));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  const bundle = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8")) as GitHubTokenBundle;
  if (typeof bundle.accessToken !== "string" || typeof bundle.refreshToken !== "string") throw new Error("github oauth token bundle malformed");
  return bundle;
}

async function postTokenGrant(opts: GitHubOAuthOptions, grant: Record<string, string>): Promise<{ bundle: GitHubTokenBundle; installationId: unknown }> {
  const fetchFn = opts.fetchFn ?? fetch;
  const res = await fetchFn(opts.tokenUrl ?? "https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ client_id: opts.oauthClientId, client_secret: opts.oauthClientSecret, ...grant }),
  });
  if (res.status !== 200) throw new Error(`github oauth token exchange failed: HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, unknown>;
  const now = (opts.now ?? Date.now)();
  if (typeof body.access_token !== "string" || body.access_token === "" || typeof body.refresh_token !== "string" || typeof body.expires_in !== "number" || !(body.expires_in > 0)) {
    throw new Error("github oauth token exchange returned an unexpected shape");
  }
  return {
    bundle: {
      accessToken: body.access_token, refreshToken: body.refresh_token, accessExpiresAt: new Date(now + body.expires_in * 1000).toISOString(),
      refreshExpiresAt: typeof body.refresh_token_expires_in === "number" && body.refresh_token_expires_in > 0 ? new Date(now + body.refresh_token_expires_in * 1000).toISOString() : null,
    },
    installationId: body.installation_id,
  };
}

/** Callback: state verified and consumed before any exchange; every failure throws the one uniform message. */
export async function handleGitHubOAuthCallback(
  store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions,
  input: { code?: unknown; state?: unknown; installationId?: unknown },
): Promise<{ tenantId: string; login: string | null }> {
  const uniform = () => { throw new VaultValidationError(FAIL); };
  assertConfigured(opts);
  if (!secretManager || !opts.appId || !opts.privateKeyPem) uniform();
  const tenantId = verifyAndConsumeState(store, opts, input.state);
  if (typeof input.code !== "string" || input.code === "") uniform();
  if (store.getGitHubInstallation(tenantId)) uniform();
  let bundle: GitHubTokenBundle; let responseInstallationId: unknown;
  try {
    ({ bundle, installationId: responseInstallationId } = await postTokenGrant(opts, { code: input.code as string }));
  } catch { return uniform(); }
  const installationId = normalizeId(input.installationId) ?? normalizeId(responseInstallationId);
  if (installationId === null) uniform();
  if (normalizeId(opts.configInstallationId) === installationId || store.isGitHubInstallationTaken(installationId!)) uniform();
  let verified;
  try {
    verified = await verifyGitHubInstallation({ appId: opts.appId!, privateKeyPem: opts.privateKeyPem!, apiUrl: opts.apiUrl, fetchFn: opts.fetchFn }, installationId!);
  } catch { return uniform(); }
  try {
    await secretManager!.putCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(opts.oauthStateSecret!, bundle!));
  } catch { return uniform(); }
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  if (!store.registerGitHubInstallation(tenantId, { installationId: verified.installationId, accountLogin: verified.accountLogin, accountId: verified.accountId, createdAt: nowIso })) return uniform();
  store.putGitHubOAuthConnection(tenantId, verified.installationId, verified.accountLogin, "connected", nowIso);
  return { tenantId, login: verified.accountLogin };
}

async function loadBundle(secretManager: SecretManagerLike, opts: GitHubOAuthOptions, tenantId: string): Promise<GitHubTokenBundle> {
  const stored = await secretManager.getCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET);
  if (!stored) throw new GitHubReconnectError("github sign-in required");
  return decryptGitHubOAuthTokens(opts.oauthStateSecret!, stored.bytes);
}

/** A fresh user access token for a tenant; refreshes (and persists rotation) when near expiry. */
export async function getFreshGitHubAccessToken(store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions, tenantId: string): Promise<string> {
  const reconnect = () => { throw new GitHubReconnectError("github sign-in required"); };
  if (!secretManager || !opts.oauthStateSecret || !opts.oauthClientId || !opts.oauthClientSecret) reconnect();
  const conn = store.getGitHubOAuthConnection(tenantId);
  if (!conn || conn.status !== "connected") reconnect();
  let bundle: GitHubTokenBundle;
  try { bundle = await loadBundle(secretManager!, opts, tenantId); } catch { return reconnect(); }
  if (Date.parse(bundle!.accessExpiresAt) - (opts.now ?? Date.now)() > REFRESH_MARGIN_MS) return bundle!.accessToken;
  try {
    const { bundle: rotated } = await postTokenGrant(opts, { grant_type: "refresh_token", refresh_token: bundle!.refreshToken });
    await secretManager!.putCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(opts.oauthStateSecret!, rotated));
    return rotated.accessToken;
  } catch {
    store.setGitHubOAuthConnectionStatus(tenantId, "disconnected", new Date((opts.now ?? Date.now)()).toISOString());
    return reconnect();
  }
}

/**
 * MCP gate: a fresh connect URL when the tenant must (re)connect, else
 * null (proceed). A manually registered installation with no OAuth
 * connection keeps the ENC-808 fallback path; the operator tenant is
 * config-only and never intercepted.
 */
export async function githubConnectUrlIfRequired(store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions, principal: Principal): Promise<string | null> {
  if (!isTenantPrincipal(principal) || principal.tenantId === opts.operatorTenantId) return null;
  const tenantId = principal.tenantId;
  const conn = store.getGitHubOAuthConnection(tenantId);
  if (!conn && store.getGitHubInstallation(tenantId)) return null;
  if (conn?.status === "connected") {
    try { await getFreshGitHubAccessToken(store, secretManager, opts, tenantId); return null; } catch { /* fall through to a fresh URL */ }
  }
  return createGitHubConnectUrl(store, opts, principal);
}
