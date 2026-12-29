// GitHub App OAuth connect flow (ENC-1023 P2-A): signed single-use state
// is verified and consumed before any code exchange; tokens are stored
// encrypted in the tenant vault and exist only in memory at pull time.
// The manual installation route (ENC-808) stays the fallback.
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { assertGitHubTenantPrincipal, isGitHubTenantPrincipal, isLiveGitHubConnection, normalizeGitHubInstallationIdOrNull, type GitHubInstallationOptions } from "./github-installations.js";
import type { Principal } from "./principal.js";
import type { SecretManagerLike } from "./secret-manager.js";
import type { EventStore } from "./store.js";
import { VaultValidationError, decryptTenantSecret, encryptTenantSecret, githubApiHeaders, normalizeGitHubApiUrl, resolveGitHubFetchFn, signGitHubAppJwt, verifyGitHubInstallation } from "./vault.js";

export const GITHUB_OAUTH_TOKENS_SECRET = "CAC_VAULT_GITHUB_OAUTH_TOKENS";
export const GITHUB_OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_GITHUB_OAUTH_CALLBACK_ORIGIN = "https://cac.enclave-app.com";
const FAIL = "github connection could not be completed", REFRESH_MARGIN_MS = 60_000, TOKEN_TIMEOUT_MS = 5_000;

/** Raised when a tenant must reconnect; callers surface a fresh connect URL only. */
export class GitHubReconnectError extends Error {}

/**
 * Branch-level diagnostics for a failed OAuth callback (ENC-1145): one
 * reason per failure branch so a failed connect names its reason in the
 * daemon log and on the failure page. Diagnostics only: the thrown
 * message stays the one uniform FAIL text (the not-configured branch
 * keeps its original message), and no gate, ordering, or binding
 * behaviour changes. Tenant/installation ids ride along only when
 * already known at the branch that failed.
 */
export type GitHubOAuthCallbackReason =
  | "not_configured"
  | "secret_manager_missing"
  | "state_malformed"
  | "state_signature"
  | "state_expired"
  | "state_consumed_or_unknown"
  | "state_tenant_mismatch"
  | "code_missing"
  | "exchange_failed"
  | "exchange_shape"
  | "installation_id_mismatch"
  | "installation_id_missing"
  | "installation_id_ambiguous"
  | "user_installations"
  | "user_installations_missing"
  | "config_installation_gate"
  | "existing_installation_mismatch"
  | "installation_taken"
  | "verify_installation"
  | "verify_installation_mismatch"
  | "register_installation"
  | "store_tokens";

/** A callback failure reason, including the route-level fallback for throws outside the coded branches. */
export type GitHubOAuthCallbackFailureReason = GitHubOAuthCallbackReason | "unexpected";

export class GitHubOAuthCallbackError extends VaultValidationError {
  readonly reason: GitHubOAuthCallbackReason;
  readonly tenantId: string | null;
  readonly installationId: string | null;
  constructor(reason: GitHubOAuthCallbackReason, fields: { tenantId?: string | null; installationId?: string | null; message?: string } = {}) {
    super(fields.message ?? FAIL);
    this.name = "GitHubOAuthCallbackError";
    this.reason = reason;
    this.tenantId = fields.tenantId ?? null;
    this.installationId = fields.installationId ?? null;
  }
}

/** Inherited operatorTenantId gates the config id: only that tenant may connect it. */
export interface GitHubOAuthOptions extends GitHubInstallationOptions {
  oauthClientId?: string;
  oauthClientSecret?: string;
  oauthStateSecret?: string;
  oauthCallbackOrigin: string;
  tokenUrl?: string;
  now?: () => number;
}

/** Options after assertConfigured: every OAuth secret present, typed. */
export type ConfiguredGitHubOAuthOptions = GitHubOAuthOptions & { oauthClientId: string; oauthClientSecret: string; oauthStateSecret: string; appId: string; privateKeyPem: string };
export interface GitHubTokenBundle { accessToken: string; refreshToken: string; accessExpiresAt: string; refreshExpiresAt: string | null; }
type Store = Pick<EventStore, "putGitHubOAuthState" | "consumeGitHubOAuthState" | "getGitHubInstallation" | "isGitHubInstallationTaken" | "registerGitHubInstallation" | "unregisterGitHubInstallation" | "putGitHubOAuthConnection" | "getGitHubOAuthConnection" | "setGitHubOAuthConnectionStatus">;

/** Extract the diagnostics fields from an unknown callback failure; non-coded throws fall back to `unexpected`. */
export function describeGitHubOAuthCallbackError(err: unknown): { reason: GitHubOAuthCallbackFailureReason; tenantId: string | null; installationId: string | null } {
  if (err instanceof GitHubOAuthCallbackError) return { reason: err.reason, tenantId: err.tenantId, installationId: err.installationId };
  return { reason: "unexpected", tenantId: null, installationId: null };
}

function assertConfigured(opts: GitHubOAuthOptions): asserts opts is ConfiguredGitHubOAuthOptions {
  if (!opts.oauthClientId || !opts.oauthClientSecret || !opts.oauthStateSecret || !opts.appId || !opts.privateKeyPem) throw new VaultValidationError("github oauth is not configured on the daemon");
}

/**
 * Startup gate (ENC-1147): connected tokens live only in the secret
 * manager, so a daemon that can mint GitHub connect URLs but has no
 * secret manager sends tenants into a callback that can only fail
 * (secret_manager_missing). The gate fires on the same full shape
 * assertConfigured requires (client id and secret, state secret, app
 * id, app private key): a partial shape cannot mint URLs at all, so
 * it boots as before. The entry point calls this before booting so
 * the mintable-but-unstorable shape fails at startup with a named
 * error.
 */
export function assertGitHubOAuthSecretManager(opts: Pick<GitHubOAuthOptions, "oauthClientId" | "oauthClientSecret" | "oauthStateSecret" | "appId" | "privateKeyPem">, secretManager: SecretManagerLike | undefined): void {
  if (opts.oauthClientId && opts.oauthClientSecret && opts.oauthStateSecret && opts.appId && opts.privateKeyPem && !secretManager) {
    throw new Error("github oauth is fully configured (client id and secret, state secret, app id, and app private key present) but no secret manager is configured: set the CAC_GCP secret manager settings so connected github tokens have encrypted storage");
  }
}
const signState = (secret: string, body: string) => createHmac("sha256", secret).update(body, "utf8").digest("base64url");

const appSlugCache = new Map<string, Promise<string>>();

/**
 * The configured app's slug, resolved once per app id via GET /app
 * with an app JWT (ENC-1338: GET /apps/{app_id} rejects app JWTs
 * live) and cached for the process lifetime; failures evict so the
 * next connect retries. No hard-coded slug anywhere.
 */
async function resolveGitHubAppSlug(opts: ConfiguredGitHubOAuthOptions): Promise<string> {
  const apiUrl = normalizeGitHubApiUrl(opts.apiUrl), key = `${apiUrl}|${opts.appId}`;
  const hit = appSlugCache.get(key);
  if (hit) return hit;
  const promise = resolveGitHubAppSlugUncached(opts, apiUrl).catch((err: unknown) => { appSlugCache.delete(key); throw err; });
  appSlugCache.set(key, promise);
  return promise;
}

async function resolveGitHubAppSlugUncached(opts: ConfiguredGitHubOAuthOptions, apiUrl: string): Promise<string> {
  const jwt = signGitHubAppJwt(opts.appId, opts.privateKeyPem, (opts.now ?? Date.now)());
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
  let res: Response;
  try {
    res = await resolveGitHubFetchFn(opts.fetchFn)(`${apiUrl}/app`, { signal: controller.signal, headers: githubApiHeaders(jwt) });
  } catch { throw new VaultValidationError("github app lookup failed"); } finally { clearTimeout(timer); }
  if (res.status !== 200) throw new VaultValidationError(`github app lookup failed: HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { slug?: unknown } | null;
  if (typeof body?.slug !== "string" || !/^[a-z0-9][a-z0-9-]*$/i.test(body.slug)) throw new VaultValidationError("github app lookup returned an unexpected shape");
  return body.slug;
}

/**
 * Mint a fresh connect URL for a tenant or dashboard operator
 * principal (ENC-1087, ENC-1127). ENC-1338: the URL is the app's
 * installation flow, not a plain OAuth authorize URL, so one GitHub
 * flow installs and authorizes; the signed state rides the
 * installation URL and GitHub delivers it (with code and
 * installation_id) to the callback exactly as before.
 */
export async function createGitHubConnectUrl(store: Store, opts: GitHubOAuthOptions, principal: Principal): Promise<string> {
  const tenantId = assertGitHubTenantPrincipal(principal);
  assertConfigured(opts);
  const slug = await resolveGitHubAppSlug(opts);
  const now = (opts.now ?? Date.now)(), nonce = randomBytes(24).toString("base64url");
  const payload = { t: tenantId, n: nonce, e: now + GITHUB_OAUTH_STATE_TTL_MS }, body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  store.putGitHubOAuthState(nonce, tenantId, new Date(payload.e).toISOString(), new Date(now).toISOString());
  const state = `${body}.${signState(opts.oauthStateSecret, body)}`;
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?${new URLSearchParams({ state }).toString()}`;
}

/** Validate signature, expiry, and single-use consume; returns the bound tenant. Throws uniform. */
function verifyAndConsumeState(store: Store, opts: ConfiguredGitHubOAuthOptions, state: unknown): string {
  // ENC-1145: the signed payload tenant is attached to coded failures
  // only after the signature verifies; before that nothing is trusted.
  // The store consume conflates unknown, consumed, and expired rows in
  // one null, so those stay one reason (state_consumed_or_unknown)
  // rather than changing store semantics to split them.
  function fail(reason: GitHubOAuthCallbackReason, tenantId: string | null = null): never { throw new GitHubOAuthCallbackError(reason, { tenantId }); }
  if (typeof state !== "string" || state === "") fail("state_malformed");
  const parts = (state).split(".");
  if (parts.length !== 2) fail("state_malformed");
  const expected = Buffer.from(signState(opts.oauthStateSecret, parts[0])), presented = Buffer.from(parts[1]);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) fail("state_signature");
  let payload: { t?: unknown; n?: unknown; e?: unknown };
  try { payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { fail("state_malformed"); }
  const now = (opts.now ?? Date.now)();
  const t = payload?.t, n = payload?.n, e = payload?.e;
  const signedTenant = typeof t === "string" && t !== "" ? t : null;
  if (typeof t !== "string" || t === "" || typeof n !== "string" || typeof e !== "number") fail("state_malformed", signedTenant);
  if (e <= now) fail("state_expired", signedTenant);
  const tenantId = store.consumeGitHubOAuthState(n, new Date(now).toISOString());
  if (tenantId === null) fail("state_consumed_or_unknown", signedTenant);
  if (tenantId !== t) fail("state_tenant_mismatch", signedTenant);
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

/** Internal marker so the callback can label a malformed token response (ENC-1145); message unchanged for refresh callers. */
class TokenExchangeShapeError extends Error {}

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
  if (typeof body.access_token !== "string" || body.access_token === "" || typeof body.refresh_token !== "string" || typeof body.expires_in !== "number" || !(body.expires_in > 0)) throw new TokenExchangeShapeError("github oauth token exchange returned an unexpected shape");
  const expiry = (secs: unknown) => (typeof secs === "number" && secs > 0 ? new Date(now + secs * 1000).toISOString() : null);
  return { bundle: { accessToken: body.access_token, refreshToken: body.refresh_token, accessExpiresAt: new Date(now + (body.expires_in) * 1000).toISOString(), refreshExpiresAt: expiry(body.refresh_token_expires_in) }, installationId: body.installation_id };
}

const USER_INSTALLATIONS_PAGE_SIZE = 100;

/**
 * Every installation id the exchanged user token can see, across all
 * pages of /user/installations (ENC-1149): pages of 100 are followed
 * until the collected entries account for the reported total_count.
 * Returns null when any page fails or the collected set cannot be
 * reconciled with total_count, so the caller fails closed instead of
 * verifying or resolving against a partial list.
 */
async function fetchUserInstallationIds(opts: ConfiguredGitHubOAuthOptions, accessToken: string): Promise<string[] | null> {
  const base = (opts.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
  const ids = new Set<string>();
  let collected = 0, total: number | null = null;
  for (let page = 1; ; page += 1) {
    let res: Response;
    try {
      res = await (opts.fetchFn ?? fetch)(`${base}/user/installations?per_page=${USER_INSTALLATIONS_PAGE_SIZE}&page=${page}`, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/vnd.github+json" } });
    } catch { return null; }
    if (res.status !== 200) return null;
    let body: { total_count?: unknown; installations?: unknown };
    try { body = (await res.json()) as { total_count?: unknown; installations?: unknown }; } catch { return null; }
    const pageTotal = typeof body.total_count === "number" && Number.isSafeInteger(body.total_count) && body.total_count >= 0 ? body.total_count : null;
    if (pageTotal === null || !Array.isArray(body.installations)) return null;
    if (total === null) total = pageTotal; else if (pageTotal !== total) return null;
    collected += body.installations.length;
    if (collected > total) return null;
    for (const entry of body.installations) {
      const id = normalizeGitHubInstallationIdOrNull((entry as { id?: unknown } | null)?.id);
      if (id !== null) ids.add(id);
    }
    if (collected === total) return [...ids];
    if (body.installations.length < USER_INSTALLATIONS_PAGE_SIZE) return null;
  }
}

type InstallationIdResolution =
  | { outcome: "resolved"; installationId: string }
  | { outcome: "missing" | "ambiguous" | "not_in_list" };

/**
 * Pure installation-id resolution (ENC-1149): a supplied id (callback
 * parameter first, token response second) stands when the user's
 * list contains it; with no supplied id, exactly one listed
 * installation resolves the connection, several are ambiguous, and
 * none leaves the id missing.
 */
function resolveInstallationId(claimed: string | null, fromResponse: string | null, userIds: string[]): InstallationIdResolution {
  const supplied = claimed ?? fromResponse;
  if (supplied !== null) return userIds.includes(supplied) ? { outcome: "resolved", installationId: supplied } : { outcome: "not_in_list" };
  if (userIds.length === 0) return { outcome: "missing" };
  if (userIds.length > 1) return { outcome: "ambiguous" };
  return { outcome: "resolved", installationId: userIds[0] };
}

/** Callback: state verified and consumed before any exchange; every failure throws the one uniform message. */
export async function handleGitHubOAuthCallback(
  store: Store, secretManager: SecretManagerLike | undefined, opts: GitHubOAuthOptions,
  input: { code?: unknown; state?: unknown; installationId?: unknown },
): Promise<{ tenantId: string; login: string | null }> {
  // ENC-1145: diagnostics only. Each branch keeps its exact gate,
  // order, and outcome; fail() only swaps the uniform throw for the
  // same message carrying a branch reason the route can log and show.
  function fail(reason: GitHubOAuthCallbackReason, fields: { tenantId?: string | null; installationId?: string | null } = {}): never { throw new GitHubOAuthCallbackError(reason, fields); }
  try { assertConfigured(opts); } catch (err) {
    if (err instanceof VaultValidationError) throw new GitHubOAuthCallbackError("not_configured", { message: err.message });
    throw err;
  }
  if (!secretManager) fail("secret_manager_missing"); const sm = secretManager;
  const tenantId = verifyAndConsumeState(store, opts, input.state);
  if (typeof input.code !== "string" || input.code === "") fail("code_missing", { tenantId });
  const existing = store.getGitHubInstallation(tenantId);
  const claimedForLog = normalizeGitHubInstallationIdOrNull(input.installationId);
  let exchanged!: Awaited<ReturnType<typeof postTokenGrant>>, exchangeFailure: "exchange_shape" | "exchange_failed" | null = null;
  try {
    exchanged = await postTokenGrant(opts, { code: input.code });
  } catch (err) {
    exchangeFailure = err instanceof TokenExchangeShapeError ? "exchange_shape" : "exchange_failed";
  }
  if (exchangeFailure !== null) fail(exchangeFailure, { tenantId, installationId: claimedForLog });
  const { bundle, installationId: responseInstallationId } = exchanged, claimed = claimedForLog, fromResponse = normalizeGitHubInstallationIdOrNull(responseInstallationId);
  if (claimed !== null && fromResponse !== null && claimed !== fromResponse) fail("installation_id_mismatch", { tenantId, installationId: claimed });
  // The user's full installation list verifies a supplied id and
  // resolves the id when neither source supplied one (ENC-1149).
  const userIds = await fetchUserInstallationIds(opts, bundle.accessToken);
  if (userIds === null) fail("user_installations", { tenantId, installationId: claimed ?? fromResponse });
  const resolution = resolveInstallationId(claimed, fromResponse, userIds);
  if (resolution.outcome === "missing") fail("installation_id_missing", { tenantId });
  if (resolution.outcome === "ambiguous") fail("installation_id_ambiguous", { tenantId });
  if (resolution.outcome === "not_in_list") fail("user_installations_missing", { tenantId, installationId: claimed ?? fromResponse });
  if (resolution.outcome !== "resolved") fail("user_installations", { tenantId, installationId: claimed ?? fromResponse });
  const installationId = resolution.installationId;
  if (normalizeGitHubInstallationIdOrNull(opts.configInstallationId) === installationId && tenantId !== opts.operatorTenantId) fail("config_installation_gate", { tenantId, installationId });
  if (existing ? existing.installationId !== installationId : store.isGitHubInstallationTaken(installationId)) fail(existing ? "existing_installation_mismatch" : "installation_taken", { tenantId, installationId });
  let verified;
  try { verified = await verifyGitHubInstallation({ appId: opts.appId, privateKeyPem: opts.privateKeyPem, apiUrl: opts.apiUrl, fetchFn: opts.fetchFn }, installationId); } catch { fail("verify_installation", { tenantId, installationId }); }
  if (verified.installationId !== installationId) fail("verify_installation_mismatch", { tenantId, installationId });
  const nowIso = new Date((opts.now ?? Date.now)()).toISOString();
  if (!existing && !store.registerGitHubInstallation(tenantId, { installationId: verified.installationId, accountLogin: verified.accountLogin, accountId: verified.accountId, createdAt: nowIso })) fail("register_installation", { tenantId, installationId });
  try {
    await sm.putCiphertext(tenantId, GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(opts.oauthStateSecret, bundle));
    store.putGitHubOAuthConnection(tenantId, verified.installationId, verified.accountLogin, "connected", nowIso);
  } catch { if (!existing) store.unregisterGitHubInstallation(tenantId); fail("store_tokens", { tenantId, installationId }); }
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
