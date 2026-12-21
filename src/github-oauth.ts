// GitHub App OAuth connect flow (ENC-1023 P2-A): signed single-use state
// is verified and consumed before any code exchange; tokens are stored
// encrypted in the tenant vault and exist only in memory at pull time.
// The manual installation route (ENC-808) stays the fallback.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { assertGitHubTenantPrincipal, isGitHubTenantPrincipal, isLiveGitHubConnection, normalizeGitHubInstallationIdOrNull, type GitHubInstallationOptions } from "./github-installations.js";
import type { Principal } from "./principal.js";
import type { SecretManagerLike } from "./secret-manager.js";
import type { EventStore } from "./store.js";
import { VaultValidationError, decryptTenantSecret, encryptTenantSecret, verifyGitHubInstallation } from "./vault.js";

export const GITHUB_OAUTH_TOKENS_SECRET = "CAC_VAULT_GITHUB_OAUTH_TOKENS";
export const GITHUB_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_GITHUB_OAUTH_CALLBACK_ORIGIN = "https://cac.enclave-app.com";
const FAIL = "github connection could not be completed", REFRESH_MARGIN_MS = 60_000, TOKEN_TIMEOUT_MS = 5_000;

/** Raised when a tenant must reconnect; callers surface a fresh connect URL only. */
export class GitHubReconnectError extends Error {}

/** Inherited operatorTenantId gates the config id: only that tenant may connect it. */
export interface GitHubOAuthOptions extends GitHubInstallationOptions {
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthStateSecret?: string;
  oauthCallbackOrigin: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  now?: () => number;
}

/** Options after assertConfigured: every OAuth secret present, typed. */
export type ConfiguredGitHubOAuthOptions = GitHubOAuthOptions & { oauthClientId: string; oauthClientSecret: string; oauthStateSecret: string; appId: string; privateKeyPem: string };
export interface GitHubTokenBundle { accessToken: string; refreshToken: string; accessExpiresAt: string; refreshExpiresAt: string | null; }
type Store = Pick<EventStore, "putGitHubOAuthState" | "consumeGitHubOAuthState" | "getGitHubInstallation" | "isGitHubInstallationTaken" | "registerGitHubInstallation" | "unregisterGitHubInstallation" | "putGitHubOAuthConnection" | "getGitHubOAuthConnection" | "setGitHubOAuthConnectionStatus">;

function assertConfigured(opts: GitHubOAuthOptions): asserts opts is ConfiguredGitHubOAuthOptions {
  if (!opts.oauthClientId || !opts.oauthClientSecret || !opts.oauthStateSecret || !opts.appId || !opts.privateKeyPem) throw new VaultValidationError("github oauth is not configured on the daemon");
}
const signState = (secret: string, body: string) => createHmac("sha256", secret).update(body, "utf8").digest("base64url");

/** Mint a fresh connect URL for a tenant or dashboard operator principal (ENC-1087, ENC-1127). */
export function createGitHubConnectUrl(store: Store, opts: GitHubOAuthOptions, principal: Principal): string {
  const tenantId = assertGitHubTenantPrincipal(principal);
  assertConfigured(opts);
  const now = (opts.now ?? Date.now)(), nonce = randomBytes(24).toString("base64url");
  const payload = { t: tenantId, n: nonce, e: now + GITHUB_OAUTH_STATE_TTL_MS }, body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  store.putGitHubOAuthState(nonce, tenantId, new Date(payload.e).toISOString(), new Date(now).toISOString());
  const qs = new URLSearchParams({ client_id: opts.oauthClientId, redirect_uri: `${opts.oauthCallbackOrigin.replace(/\/$/, "")}/auth/github/callback`, state: `${body}.${signState(opts.oauthStateSecret, body)}` });
  return `${(opts.authorizeUrl ?? "https://github.com/login/oauth/authorize").replace(/\/$/, "")}?${qs.toString()}`;
}

/** Validate signature, expiry, and single-use consume; returns the bound tenant. Throws uniform. */
function verifyAndConsumeState(store: Store, opts: ConfiguredGitHubOAuthOptions, state: unknown): string {
  function fail(): never { throw new VaultValidationError(FAIL); }
  if (typeof state !== "string" || state === "") fail();
  const parts = (state).split(".");
  if (parts.length !== 2) fail();
  const expected = Buffer.from(signState(opts.oauthStateSecret, parts[0])), presented = Buffer.from(parts[1]);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) fail();
  let payload: { t?: unknown; n?: unknown; e?: unknown };
  try { payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { fail(); }
  const now = (opts.now ?? Date.now)();
  const t = payload?.t, n = payload?.n, e = payload?.e;
  if (typeof t !== "string" || t === "" || typeof n !== "string" || typeof e !== "number" || e <= now) fail();
  const tenantId = store.consumeGitHubOAuthState(n, new Date(now).toISOString());
  if (tenantId === null || tenantId !== t) fail();
  return tenantId;
}

const tokenKey = (secret: string) => Buffer.from(hkdfSync("sha256", secret, "", "cac-github-oauth-tokens-v1", 32));
/** Token bundle encryption reuses the shared vault ciphertext format. */
export const encryptGitHubOAuthTokens = (secret: string, bundle: GitHubTokenBundle) => encryptTenantSecret(tokenKey(secret), JSON.stringify(bundle), GITHUB_OAUTH_TOKENS_SECRET);
export function decryptGitHubOAuthTokens(secret: string, bytes: Buffer): GitHubTokenBundle {
  const bundle = JSON.parse(decryptTenantSecret(tokenKey(secret), bytes, GITHUB_OAUTH_TOKENS_SECRET)) as GitHubTokenBundle;
  if (typeof bundle.accessToken !== "string" || typeof bundle.refreshToken !== "string") throw new Error("github oauth token bundle malformed");
  return bundle;
}

async function postTokenGrant(opts: ConfiguredGitHubOAuthOptions, grant: Record<string, string>): Promise<{ bundle: GitHubTokenBundle; installationId: unknown }> {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  let res: Response;
  try {
    res = await (opts.fetchFn ?? fetch)(opts.tokenUrl ?? "https://github.com/login/oauth/access_token", {
      method: "POST", signal: controller.signal, headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_id: opts.oauthClientId, client_secret: opts.oauthClientSecret, ...grant }),
    });
  } finally { clearTimeout(timer); }
  if (res.status !== 200) throw new Error(`github oauth token exchange failed: HTTP ${res.status}`);
  const body = (await res.json()) as Record<string, unknown>, now = (opts.now ?? Date.now)();
  if (typeof body.access_token !== "string" || body.access_token === "" || typeof body.refresh_token !== "string" || typeof body.expires_in !== "number" || !(body.expires_in > 0)) throw new Error("github oauth token exchange returned an unexpected shape");
  const expiry = (secs: unknown) => (typeof secs === "number" && secs > 0 ? new Date(now + secs * 1000).toISOString() : null);
  return { bundle: { accessToken: body.access_token, refreshToken: body.refresh_token, accessExpiresAt: new Date(now + (body.expires_in) * 1000).toISOString(), refreshExpiresAt: expiry(body.refresh_token_expires_in) }, installationId: body.installation_id };
}

/** Callback: state verified and consumed before any exchange; every failure throws the one uniform message. */
export async function handleGitHubOAuthCallback(
  store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions,
  input: { code?: unknown; state?: unknown; installationId?: unknown },
): Promise<{ tenantId: string; login: string | null }> {
  function uniform(): never { throw new VaultValidationError(FAIL); }
  assertConfigured(opts);
  if (!secretManager) uniform(); const sm = secretManager;
  const tenantId = verifyAndConsumeState(store, opts, input.state);
  if (typeof input.code !== "string" || input.code === "") uniform();
  const existing = store.getGitHubInstallation(tenantId);
  const exchanged = await postTokenGrant(opts, { code: input.code }).catch(() => null); if (!exchanged) return uniform();
  const { bundle, installationId: responseInstallationId } = exchanged, claimed = normalizeGitHubInstallationIdOrNull(input.installationId), fromResponse = normalizeGitHubInstallationIdOrNull(responseInstallationId);
  const installationId = claimed ?? fromResponse;
  if (claimed !== null && fromResponse !== null && claimed !== fromResponse) uniform();
  if (installationId === null) uniform();
  // The exchanged user token must itself be authorized for this installation.
  try {
    const res = await (opts.fetchFn ?? fetch)(`${(opts.apiUrl ?? "https://api.github.com").replace(/\/$/, "")}/user/installations`, { headers: { authorization: `Bearer ${bundle.accessToken}`, accept: "application/vnd.github+json" } });
    if (res.status !== 200) return uniform();
    const list = ((await res.json()) as { installations?: { id?: unknown }[] }).installations ?? [];
    if (!list.some((i) => normalizeGitHubInstallationIdOrNull(i.id) === installationId)) return uniform();
  } catch { return uniform(); }
  if (normalizeGitHubInstallationIdOrNull(opts.configInstallationId) === installationId && tenantId !== opts.operatorTenantId) uniform();
  if (existing ? existing.installationId !== installationId : store.isGitHubInstallationTaken(installationId)) uniform();
  let verified;
  try { verified = await verifyGitHubInstallation({ appId: opts.appId, privateKeyPem: opts.privateKeyPem, apiUrl: opts.apiUrl, fetchFn: opts.fetchFn }, installationId); } catch { return uniform(); }
  if (verified.installationId !== installationId) uniform();
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  if (!existing && !store.registerGitHubInstallation(tenantId, { installationId: verified.installationId, accountLogin: verified.accountLogin, accountId: verified.accountId, createdAt: nowIso })) return uniform();
  try {
    await sm.putCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(opts.oauthStateSecret, bundle));
    store.putGitHubOAuthConnection(tenantId, verified.installationId, verified.accountLogin, "connected", nowIso);
  } catch { if (!existing) store.unregisterGitHubInstallation(tenantId); return uniform(); }
  return { tenantId, login: verified.accountLogin };
}

async function loadBundle(secretManager: SecretManagerLike, opts: ConfiguredGitHubOAuthOptions, tenantId: string): Promise<GitHubTokenBundle> {
  const stored = await secretManager.getCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET);
  if (!stored) throw new GitHubReconnectError("github sign-in required"); return decryptGitHubOAuthTokens(opts.oauthStateSecret, stored.bytes);
}
const refreshInflight = new Map<string, Promise<string>>();
/** A fresh user access token for a tenant; refreshes (and persists rotation) when near expiry. Single-flight per tenant. */
export function getFreshGitHubAccessToken(store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions, tenantId: string): Promise<string> {
  const hit = refreshInflight.get(tenantId); if (hit) return hit;
  const promise = getFreshGitHubAccessTokenInner(store, secretManager, opts, tenantId).finally(() => refreshInflight.delete(tenantId));
  refreshInflight.set(tenantId, promise);
  return promise;
}
async function getFreshGitHubAccessTokenInner(store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions, tenantId: string): Promise<string> {
  function reconnect(): never { throw new GitHubReconnectError("github sign-in required"); }
  if (!secretManager) reconnect(); const sm = secretManager, configured = opts;
  try { assertConfigured(configured); } catch { reconnect(); }
  const conn = store.getGitHubOAuthConnection(tenantId);
  if (!isLiveGitHubConnection(conn, store.getGitHubInstallation(tenantId)?.installationId)) reconnect();
  const bundle = await loadBundle(sm, configured, tenantId).catch(() => null); if (!bundle) return reconnect();
  if (Date.parse(bundle.accessExpiresAt) - (opts.now ?? Date.now)() > REFRESH_MARGIN_MS) return bundle.accessToken;
  try {
    const { bundle: rotated } = await postTokenGrant(configured, { grant_type: "refresh_token", refresh_token: bundle.refreshToken });
    await sm.putCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(configured.oauthStateSecret, rotated));
    return rotated.accessToken;
  } catch (err) {
    // Only a definitive rejection (HTTP 4xx) disconnects; transient failures keep the bundle usable later.
    if (err instanceof Error && /HTTP 4\d\d/.test(err.message)) store.setGitHubOAuthConnectionStatus(tenantId, "disconnected", new Date((opts.now ?? Date.now)()).toISOString());
    return reconnect();
  }
}
/** MCP gate: fresh connect URL when the tenant must (re)connect, else null. Manual-only keeps ENC-808 fallback; tenant and dashboard operator principals are nudged like any tenant (ENC-1087, ENC-1127). */
export async function githubConnectUrlIfRequired(store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions, principal: Principal): Promise<string | null> {
  if (!isGitHubTenantPrincipal(principal)) return null;
  const tenantId = principal.tenantId, conn = store.getGitHubOAuthConnection(tenantId);
  if (!conn && store.getGitHubInstallation(tenantId)) return null;
  if (isLiveGitHubConnection(conn, store.getGitHubInstallation(tenantId)?.installationId)) {
    try { await getFreshGitHubAccessToken(store, secretManager, opts, tenantId); return null; } catch { /* fall through to a fresh URL */ }
  }
  return createGitHubConnectUrl(store, opts, principal);
}
