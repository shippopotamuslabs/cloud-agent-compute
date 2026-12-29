// ENC-1023 P2-A: signed single-use state binds the callback tenant;
// forged/expired/replayed state never reaches the token exchange;
// taken installations fail uniformly; refresh rotation persists and
// refresh failure flips to disconnected with an MCP connect URL only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { McpServer } from "../src/mcp.js";
import { dashboardOperatorPrincipal, ownerBreakglassPrincipal, tenantPrincipal } from "../src/principal.js";
import { assertGitHubOAuthSecretManager, createGitHubConnectUrl, decryptGitHubOAuthTokens, encryptGitHubOAuthTokens, GitHubOAuthCallbackError, handleGitHubOAuthCallback, GITHUB_OAUTH_TOKENS_SECRET, type GitHubOAuthOptions } from "../src/github-oauth.js";
import { handleGitHubOAuthCallbackRoute } from "../src/dashboard-github.js";
import { GITHUB_APP_KEY_SECRET, VaultValidationError } from "../src/vault.js";
import { cleanupTestHarness, makeTestHarness } from "./helpers/dashboard-harness.js";
import { TEST_OWNER_TENANT, makeToken, makeTokenWithClaims } from "./helpers/firebase-auth.js";
import { FakeOAuthStore, fakeGitHubApi } from "./helpers/github-fake.js";
import { captureStderr } from "./helpers/capture-stderr.js";
import { InMemorySecretManager, makeKeypair } from "./helpers/tenant-vault.js";

const STATE_SECRET = "test-state-secret", FAIL = "github connection could not be completed";
let exchanges = 0, failRefresh = false;
const tokenJson = (a: string, r: string, inst?: number) => new Response(JSON.stringify({ access_token: a, refresh_token: r, expires_in: 3600, refresh_token_expires_in: 7776000, token_type: "bearer", ...(inst ? { installation_id: inst } : {}) }), { status: 200, headers: { "content-type": "application/json" } });

async function makeHarness() {
  exchanges = 0; failRefresh = false;
  const api = fakeGitHubApi([]);
  const fetchFn = (async (url: unknown, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/user/installations")) return new Response(JSON.stringify({ total_count: 3, installations: [{ id: 555 }, { id: 666 }, { id: 987 }] }), { status: 200 });
    if (!u.includes("/login/oauth/access_token")) return api(u, init);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    exchanges += 1;
    if (body.grant_type === "refresh_token") return failRefresh ? new Response("{}", { status: 400 }) : tokenJson("gho_access_rotated", "gho_refresh_rotated");
    return tokenJson("gho_access_1", "gho_refresh_1", Number(String(body.code ?? "").replace(/^code-/, "") || "555"));
  }) as unknown as typeof fetch;
  const { privatePem } = makeKeypair();
  const sm = new InMemorySecretManager();
  const h = await makeTestHarness({ dataDirPrefix: "cac-enc1023-", secretManager: sm, vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: { appId: "6089607", installationId: "987", apiUrl: "https://github.fake", fetchFn, oauthClientId: "Iv-test-client", oauthClientSecret: "test-client-secret", oauthStateSecret: STATE_SECRET, oauthCallbackOrigin: "https://cac.enclave-app.com" } });
  return { h, sm };
}

async function connectState(h: Awaited<ReturnType<typeof makeHarness>>["h"], headers: Record<string, string>): Promise<string> {
  const res = await fetch(h.base + "/api/account/github/connect", { method: "POST", headers });
  assert.equal(res.status, 201);
  const url = ((await res.json()) as { url: string }).url;
  // ENC-1338: installation-flow URL, not a plain OAuth authorize URL.
  const parsed = new URL(url);
  assert.equal(parsed.host, "github.com", url);
  assert.equal(parsed.pathname, "/apps/enclave-test-app/installations/new", url);
  assert.ok(parsed.searchParams.get("state"), url);
  return parsed.searchParams.get("state")!;
}
const callback = (h: Awaited<ReturnType<typeof makeHarness>>["h"], qs: string) => fetch(`${h.base}/auth/github/callback?${qs}`);
function signedState(payload: Record<string, unknown>): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${createHmac("sha256", STATE_SECRET).update(body).digest("base64url")}`;
}

test("callback: state verified and consumed before exchange; happy path binds and vaults tokens", { timeout: 120_000 }, async () => {
  const { h, sm } = await makeHarness();
  try {
    assert.equal((await fetch(h.base + "/api/account/github/connect", { method: "POST" })).status, 401, "unauthenticated connect");
    const op = await fetch(h.base + "/api/account/github/connect", { method: "POST", headers: h.asOwner });
    assert.equal(op.status, 400); assert.deepEqual(await op.json(), { error: "github installation registration is tenant-only" });

    const forged = (await connectState(h, h.asA)); const tampered = forged.slice(0, -2) + (forged.at(-2) === "A" ? "B" : "A") + forged.slice(-1);
    let res = await callback(h, `code=code-555&state=${encodeURIComponent(tampered)}`);
    assert.equal(res.status, 400); assert.match(await res.text(), /could not be completed/); assert.equal(exchanges, 0, "forged state: no exchange");

    const nonce = randomBytes(24).toString("base64url"); const past = new Date(Date.now() - 1000).toISOString();
    h.daemon.store.putGitHubOAuthState(nonce, "tenant-a", past, new Date().toISOString());
    res = await callback(h, `code=code-555&state=${encodeURIComponent(signedState({ t: "tenant-a", n: nonce, e: Date.now() - 1000 }))}`);
    assert.equal(res.status, 400); assert.equal(exchanges, 0, "expired state: no exchange");

    res = await callback(h, "code=code-555"); assert.equal(res.status, 400); assert.equal(exchanges, 0, "no state: no exchange");
    res = await callback(h, `state=${encodeURIComponent(await connectState(h, h.asA))}`); assert.equal(res.status, 400); assert.equal(exchanges, 0, "no code: no exchange");

    const state = await connectState(h, h.asA);
    // ENC-1338 arrival shape: code + installation_id + signed state.
    res = await callback(h, `code=code-555&installation_id=555&state=${encodeURIComponent(state)}`);
    const okText = await res.text();
    assert.equal(res.status, 200); assert.equal(exchanges, 1);
    assert.ok(!okText.includes("gho_") && !okText.includes("555") && !okText.includes("tenant-a"), "confirmation carries no tokens/ids");
    assert.equal(h.daemon.store.getGitHubInstallation("tenant-a")?.installationId, "555");
    assert.deepEqual(h.daemon.store.getGitHubOAuthConnection("tenant-a"), { installationId: "555", login: "tenant-a-org", status: "connected", updatedAt: h.daemon.store.getGitHubOAuthConnection("tenant-a")!.updatedAt });
    const stored = await sm.getCiphertext("tenant-a", GITHUB_OAUTH_TOKENS_SECRET);
    assert.equal(decryptGitHubOAuthTokens(STATE_SECRET, stored!.bytes).accessToken, "gho_access_1");
    assert.ok(!(await h.daemon.listVaultSecretNamesFor(tenantPrincipal("tenant-a"))).includes(GITHUB_OAUTH_TOKENS_SECRET), "token secret stays out of the catalog");

    res = await callback(h, `code=code-555&state=${encodeURIComponent(state)}`);
    assert.equal(res.status, 400); assert.equal(exchanges, 1, "replayed state: no second exchange");
  } finally { await cleanupTestHarness(h); }
});

test("taken installation uniform + intact; refresh rotates; refresh failure flips state and MCP returns URL only", { timeout: 120_000 }, async () => {
  const { h, sm } = await makeHarness();
  const d = h.daemon, a = tenantPrincipal("tenant-a");
  try {
    let res = await callback(h, `code=code-555&state=${encodeURIComponent(await connectState(h, h.asA))}`); assert.equal(res.status, 200); await res.text();
    res = await callback(h, `code=code-555&state=${encodeURIComponent(await connectState(h, h.asB))}`);
    assert.equal(res.status, 400); assert.match(await res.text(), /could not be completed/);
    assert.equal(d.store.getGitHubInstallation("tenant-a")?.installationId, "555", "original row intact");
    assert.equal(d.store.getGitHubInstallation("tenant-b"), null); assert.equal(d.store.getGitHubOAuthConnection("tenant-b"), null);

    const expired = { accessToken: "gho_access_1", refreshToken: "gho_refresh_1", accessExpiresAt: new Date(Date.now() - 1000).toISOString(), refreshExpiresAt: null };
    await sm.putCiphertext("tenant-a", GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(STATE_SECRET, expired));
    assert.equal(await d.getFreshGitHubAccessToken("tenant-a"), "gho_access_rotated");
    const rotated = decryptGitHubOAuthTokens(STATE_SECRET, (await sm.getCiphertext("tenant-a", GITHUB_OAUTH_TOKENS_SECRET))!.bytes);
    assert.deepEqual([rotated.accessToken, rotated.refreshToken], ["gho_access_rotated", "gho_refresh_rotated"], "rotation persisted");

    failRefresh = true;
    await sm.putCiphertext("tenant-a", GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(STATE_SECRET, { ...expired, refreshToken: "gho_refresh_rotated" }));
    await assert.rejects(() => d.getFreshGitHubAccessToken("tenant-a"), /github sign-in required/);
    assert.equal(d.store.getGitHubOAuthConnection("tenant-a")?.status, "disconnected");

    // Same-tenant reconnect reuses the existing installation row.
    res = await callback(h, `code=code-555&state=${encodeURIComponent(await connectState(h, h.asA))}`);
    assert.equal(res.status, 200); await res.text();
    assert.equal(d.store.getGitHubOAuthConnection("tenant-a")?.status, "connected");
    assert.equal(d.unregisterGitHubInstallation(a), true);
    assert.equal(d.store.getGitHubOAuthConnection("tenant-a")?.status, "disconnected", "unregister disconnects OAuth sign-in");

    const mcp = new McpServer(d);
    for (const principal of [a, tenantPrincipal("tenant-b")]) {
      const out = JSON.stringify(await mcp.callTool("env.setup_start", { environment: "x-env", repo: "owner/repo" }, principal));
      assert.ok(out.includes("connect_url") && out.includes("github.com/apps/enclave-test-app/installations/new?state="), out);
      assert.ok(!out.includes("gho_access") && !out.includes("gho_refresh") && !out.includes("test-client-secret"), "MCP payload carries no token material");
    }
    const origPut = sm.putCiphertext.bind(sm); sm.putCiphertext = async () => { throw new Error("vault unavailable"); };
    res = await callback(h, `code=code-666&state=${encodeURIComponent(await connectState(h, h.asB))}`); assert.equal(res.status, 400); await res.text(); sm.putCiphertext = origPut;
    assert.equal(d.store.getGitHubInstallation("tenant-b"), null, "vault write failure rolls back the new registration"); assert.equal(d.store.getGitHubOAuthConnection("tenant-b"), null);
  } finally { await cleanupTestHarness(h); }
});

void test("operator-tenant tenant principal: connect URL minted and nudge returns it (ENC-1087)", { timeout: 120_000 }, async () => {
  const { h } = await makeHarness();
  const d = h.daemon;
  try {
    assert.equal(d.tenantId, TEST_OWNER_TENANT);
    const asOperatorTenant = { authorization: `Bearer ${makeToken(TEST_OWNER_TENANT)}` };
    const prefix = "https://github.com/apps/enclave-test-app/installations/new?state=";

    // (2) POST connect mints a URL for the operator tenant's tenant principal.
    const res = await fetch(h.base + "/api/account/github/connect", { method: "POST", headers: asOperatorTenant });
    assert.equal(res.status, 201);
    const url = ((await res.json()) as { url: string }).url;
    assert.ok(url.startsWith(prefix), url);

    // (5) Unconnected, the MCP nudge returns a fresh URL instead of null.
    const operatorTenant = tenantPrincipal(TEST_OWNER_TENANT);
    const nudge = await d.githubConnectUrlIfRequired(operatorTenant);
    assert.ok(nudge !== null && nudge.startsWith(prefix), String(nudge));

    // Break-glass keeps its config-only path: no nudge, as before.
    assert.equal(await d.githubConnectUrlIfRequired(ownerBreakglassPrincipal(TEST_OWNER_TENANT)), null);

    // F3: the operator tenant may connect its config installation (987)
    // via OAuth; a non-operator tenant is still uniformly rejected for it.
    let cb = await callback(h, `code=code-987&state=${encodeURIComponent(await connectState(h, h.asB))}`);
    assert.equal(cb.status, 400); assert.match(await cb.text(), /could not be completed/);
    assert.equal(d.store.getGitHubInstallation("tenant-b"), null);
    cb = await callback(h, `code=code-987&state=${encodeURIComponent(await connectState(h, asOperatorTenant))}`);
    assert.equal(cb.status, 200, await cb.clone().text().catch(() => ""));
    assert.equal(d.store.getGitHubInstallation(TEST_OWNER_TENANT)?.installationId, "987");
  } finally { await cleanupTestHarness(h); }
});

void test("dashboard operator principal: connect URL minted, callback completes, nudge returns URL; break-glass stays rejected (ENC-1127)", { timeout: 120_000 }, async () => {
  const { h } = await makeHarness();
  const d = h.daemon;
  try {
    const adminUid = "admin-uid-oauth";
    const asAdmin = { authorization: `Bearer ${makeTokenWithClaims({ admin: true }, { sub: adminUid })}` };
    const prefix = "https://github.com/apps/enclave-test-app/installations/new?state=";

    // Unconnected dashboard operator gets a fresh connect URL from the nudge.
    const nudge = await d.githubConnectUrlIfRequired(dashboardOperatorPrincipal(adminUid));
    assert.ok(nudge !== null && nudge.startsWith(prefix), String(nudge));

    // Break-glass stays rejected on HTTP and returns null on the nudge.
    const op = await fetch(h.base + "/api/account/github/connect", { method: "POST", headers: h.asOwner });
    assert.equal(op.status, 400);
    assert.deepEqual(await op.json(), { error: "github installation registration is tenant-only" });
    assert.equal(await d.githubConnectUrlIfRequired(ownerBreakglassPrincipal(TEST_OWNER_TENANT)), null);

    // HTTP connect + callback succeeds for the admin-claim operator principal.
    const cb = await callback(h, `code=code-555&state=${encodeURIComponent(await connectState(h, asAdmin))}`);
    assert.equal(cb.status, 200, await cb.clone().text().catch(() => ""));
    assert.equal(d.store.getGitHubInstallation(adminUid)?.installationId, "555");
    assert.equal(d.store.getGitHubOAuthConnection(adminUid)?.status, "connected");
  } finally { await cleanupTestHarness(h); }
});

// ENC-1145: diagnostics only. Every callback failure branch names its
// reason on the failure page and in one structured stderr line, with
// the thrown message and every gate unchanged.
void test("callback diagnostics: each HTTP-reachable branch shows its reference and logs one line", { timeout: 120_000 }, async () => {
  const { h, sm } = await makeHarness();
  const d = h.daemon;
  const stderrLines: string[] = [];
  const restoreStderr = captureStderr(stderrLines);
  const failureLines = () => stderrLines.filter((l) => l.includes("github oauth callback failed"));
  try {
    const expectFailure = async (qs: string, reason: string) => {
      const before = failureLines().length;
      const res = await callback(h, qs);
      const text = await res.text();
      assert.equal(res.status, 400, reason);
      assert.ok(text.includes("GitHub connection could not be completed. Start the connection again from your account page."), reason);
      assert.ok(text.includes(`<p>Reference: ${reason}</p>`), text);
      const lines = failureLines();
      assert.equal(lines.length, before + 1, `one log line for ${reason}`);
      assert.ok(lines[lines.length - 1].includes(`reason=${reason}`), lines[lines.length - 1]);
      return lines[lines.length - 1];
    };

    // state_signature: tampered signature; nothing trusted, no ids logged.
    const good = await connectState(h, h.asA);
    const tampered = good.slice(0, -2) + (good.at(-2) === "A" ? "B" : "A") + good.slice(-1);
    let line = await expectFailure(`code=code-555&state=${encodeURIComponent(tampered)}`, "state_signature");
    assert.ok(line.includes("tenant=null") && line.includes("installation=null"), line);
    assert.ok(!line.includes(tampered) && !line.includes("code-555"), "log line carries no state or code");

    // state_malformed: no dot at all.
    line = await expectFailure("code=code-555&state=garbage", "state_malformed");
    assert.ok(line.includes("tenant=null"), line);

    // state_expired: signed payload already past its expiry.
    const expiredNonce = randomBytes(24).toString("base64url");
    d.store.putGitHubOAuthState(expiredNonce, "tenant-a", new Date(Date.now() - 1000).toISOString(), new Date().toISOString());
    line = await expectFailure(`code=code-555&state=${encodeURIComponent(signedState({ t: "tenant-a", n: expiredNonce, e: Date.now() - 1000 }))}`, "state_expired");
    assert.ok(line.includes('tenant="tenant-a"'), line);

    // state_consumed_or_unknown: signed, fresh, but nonce never stored.
    const unknownNonce = randomBytes(24).toString("base64url");
    await expectFailure(`code=code-555&state=${encodeURIComponent(signedState({ t: "tenant-a", n: unknownNonce, e: Date.now() + 60_000 }))}`, "state_consumed_or_unknown");

    // state_tenant_mismatch: nonce stored for tenant-a, payload binds tenant-b.
    const mismatchNonce = randomBytes(24).toString("base64url");
    d.store.putGitHubOAuthState(mismatchNonce, "tenant-a", new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
    line = await expectFailure(`code=code-555&state=${encodeURIComponent(signedState({ t: "tenant-b", n: mismatchNonce, e: Date.now() + 60_000 }))}`, "state_tenant_mismatch");
    assert.ok(line.includes('tenant="tenant-b"'), line);

    // code_missing: valid state, no code.
    await expectFailure(`state=${encodeURIComponent(await connectState(h, h.asA))}`, "code_missing");

    // installation_id_mismatch: claimed 666, token response says 555.
    line = await expectFailure(`code=code-555&installation_id=666&state=${encodeURIComponent(await connectState(h, h.asA))}`, "installation_id_mismatch");
    assert.ok(line.includes('tenant="tenant-a"') && line.includes('installation="666"'), line);

    // installation_id_ambiguous (ENC-1149): token response carries no
    // installation_id (code-0) and the harness user lists three
    // installations, so the list cannot resolve the id on its own.
    await expectFailure(`code=code-0&state=${encodeURIComponent(await connectState(h, h.asA))}`, "installation_id_ambiguous");

    // user_installations_missing: 444 is not in the user's installation list.
    line = await expectFailure(`code=code-444&state=${encodeURIComponent(await connectState(h, h.asA))}`, "user_installations_missing");
    assert.ok(line.includes('installation="444"'), line);

    // config_installation_gate: tenant-b may not connect the config id 987.
    await expectFailure(`code=code-987&state=${encodeURIComponent(await connectState(h, h.asB))}`, "config_installation_gate");

    // Happy path: success page unchanged and no failure line logged.
    const before = failureLines().length;
    const res = await callback(h, `code=code-555&state=${encodeURIComponent(await connectState(h, h.asA))}`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<!doctype html><title>GitHub connected</title><p>GitHub is connected. You can close this tab.</p>");
    assert.equal(failureLines().length, before, "no failure log line on success");

    // installation_taken: tenant-b reaching for tenant-a's 555.
    await expectFailure(`code=code-555&state=${encodeURIComponent(await connectState(h, h.asB))}`, "installation_taken");

    // existing_installation_mismatch: tenant-a already bound to 555, tries 666.
    await expectFailure(`code=code-666&state=${encodeURIComponent(await connectState(h, h.asA))}`, "existing_installation_mismatch");

    // store_tokens: vault write fails; the new registration rolls back.
    const origPut = sm.putCiphertext.bind(sm);
    sm.putCiphertext = () => Promise.reject(new Error("vault unavailable"));
    await expectFailure(`code=code-666&state=${encodeURIComponent(await connectState(h, h.asB))}`, "store_tokens");
    sm.putCiphertext = origPut;
    assert.equal(d.store.getGitHubInstallation("tenant-b"), null, "vault failure still rolls back");
  } finally {
    restoreStderr();
    await cleanupTestHarness(h);
  }
});

void test("callback diagnostics: route fallback names unexpected throws and logs once (ENC-1145)", async () => {
  const stderrLines: string[] = [];
  const restoreStderr = captureStderr(stderrLines);
  try {
    let body = "";
    const res = { writeHead: () => undefined, end: (chunk: string) => { body = chunk; } };
    const daemon = { handleGitHubOAuthCallback: () => Promise.reject(new Error("store exploded")) } as unknown as Parameters<typeof handleGitHubOAuthCallbackRoute>[0];
    await handleGitHubOAuthCallbackRoute(daemon, res as unknown as Parameters<typeof handleGitHubOAuthCallbackRoute>[1], new URL("https://cac.enclave-app.com/auth/github/callback?code=x&state=y"));
    assert.ok(body.includes("<p>Reference: unexpected</p>"), body);
    assert.ok(body.includes("GitHub connection could not be completed."), body);
    const lines = stderrLines.filter((l) => l.includes("github oauth callback failed"));
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("reason=unexpected") && lines[0].includes("tenant=null") && lines[0].includes("installation=null"), lines[0]);
    assert.ok(!lines[0].includes("store exploded"), "raw error text stays out of the diagnostics line");
  } finally { restoreStderr(); }
});

// Shared direct-callback harness for the ENC-1145 and ENC-1149
// suites: one fake GitHub API (token exchange, paged user
// installations, installation lookup) plus the opts, state, and
// reason plumbing both suites drive handleGitHubOAuthCallback with.
function makeDirectCallbackHarness() {
  const { privatePem } = makeKeypair();
  const knobs = {
    tokenStatus: 200,
    tokenBody: null as Record<string, unknown> | null,
    responseId: 555 as number | null,
    userStatus: 200,
    userThrows: false,
    userIds: [555] as (number | null)[],
    userPages: null as (number | null)[][] | null,
    userTotalCount: null as number | null,
    userPagesRequested: [] as number[],
    verifyStatus: 200,
    verifyId: null as number | null,
    appStatus: 200,
    appSlugCalls: 0,
  };
  const fetchFn = ((url: unknown) => {
    const u = String(url);
    if (u.includes("/login/oauth/access_token")) {
      const body = knobs.tokenBody ?? { access_token: "gho_access_1", refresh_token: "gho_refresh_1", expires_in: 3600, ...(knobs.responseId !== null ? { installation_id: knobs.responseId } : {}) };
      return Promise.resolve(new Response(JSON.stringify(body), { status: knobs.tokenStatus }));
    }
    if (u.includes("/user/installations")) {
      if (knobs.userThrows) return Promise.reject(new Error("network down"));
      const page = Number(new URL(u).searchParams.get("page") ?? "1");
      knobs.userPagesRequested.push(page);
      const entries = knobs.userPages ? (knobs.userPages[page - 1] ?? []) : (page === 1 ? knobs.userIds : []);
      const total = knobs.userTotalCount ?? (knobs.userPages ? knobs.userPages.reduce((n, pg) => n + pg.length, 0) : knobs.userIds.length);
      return Promise.resolve(new Response(JSON.stringify({ total_count: total, installations: entries.map((id) => ({ id })) }), { status: knobs.userStatus }));
    }
    if (u.endsWith("/app")) {
      knobs.appSlugCalls += 1;
      return Promise.resolve(new Response(JSON.stringify({ slug: "enclave-test-app" }), { status: knobs.appStatus }));
    }
    const match = u.match(/\/app\/installations\/([^/]+)$/);
    if (match) {
      return Promise.resolve(new Response(JSON.stringify({ id: knobs.verifyId ?? Number(match[1]), account: { login: "tenant-a-org", id: 777 }, suspended_at: null }), { status: knobs.verifyStatus }));
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  }) as unknown as typeof fetch;
  const baseOpts = (): GitHubOAuthOptions => ({
    oauthClientId: "Iv-test-client", oauthClientSecret: "test-client-secret", oauthStateSecret: STATE_SECRET,
    oauthCallbackOrigin: "https://cac.enclave-app.com", appId: "6089607", privateKeyPem: privatePem,
    operatorTenantId: "owner-tenant", configInstallationId: "987", apiUrl: "https://github.fake", fetchFn,
  });
  const freshState = async (store: FakeOAuthStore, opts: GitHubOAuthOptions) =>
    new URL(await createGitHubConnectUrl(store, opts, tenantPrincipal("tenant-a"))).searchParams.get("state")!;
  const run = async (store: FakeOAuthStore, input: { code?: unknown; installationId?: unknown }) => {
    const opts = baseOpts();
    return handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts), ...input });
  };
  const expectReason = async (runFn: () => Promise<unknown>, reason: string, message: string = FAIL) => {
    const err = await runFn().then(() => null, (e: unknown) => e);
    assert.ok(err instanceof GitHubOAuthCallbackError, `${reason}: coded error, got ${String(err)}`);
    assert.ok(err instanceof VaultValidationError, `${reason}: stays a VaultValidationError`);
    assert.equal(err.reason, reason);
    assert.equal(err.message, message, `${reason}: message unchanged`);
    return err;
  };
  const resetKnobs = () => {
    knobs.tokenStatus = 200; knobs.tokenBody = null; knobs.responseId = 555;
    knobs.userStatus = 200; knobs.userThrows = false; knobs.userIds = [555];
    knobs.userPages = null; knobs.userTotalCount = null; knobs.userPagesRequested = [];
    knobs.verifyStatus = 200; knobs.verifyId = null;
    knobs.appStatus = 200; knobs.appSlugCalls = 0;
  };
  return { knobs, baseOpts, freshState, run, expectReason, resetKnobs };
}

// Direct-branch coverage for the failures the HTTP harness fakes
// cannot reach (ENC-1145): each rejects with its distinct reason on a
// VaultValidationError carrying the unchanged uniform message.

void test("callback diagnostics: direct branches carry distinct reasons (ENC-1145)", async () => {
  const { knobs, baseOpts, freshState, expectReason } = makeDirectCallbackHarness();
  // not_configured: missing client secret, original message preserved.
  {
    const store = new FakeOAuthStore();
    const opts = { ...baseOpts(), oauthClientSecret: undefined };
    const err = await expectReason(() => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: "x.y" }), "not_configured", "github oauth is not configured on the daemon");
    assert.equal(err.tenantId, null);
  }
  // secret_manager_missing: configured, but no vault handle.
  {
    const store = new FakeOAuthStore();
    const err = await expectReason(() => handleGitHubOAuthCallback(store, undefined, baseOpts(), { code: "code-555", state: "x.y" }), "secret_manager_missing");
    assert.equal(err.tenantId, null);
  }
  // exchange_failed: token endpoint answers non-200.
  {
    const store = new FakeOAuthStore(); knobs.tokenStatus = 400;
    const opts = baseOpts();
    const err = await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "exchange_failed");
    assert.equal(err.tenantId, "tenant-a");
    knobs.tokenStatus = 200;
  }
  // exchange_shape: token endpoint answers 200 without a refresh token.
  {
    const store = new FakeOAuthStore();
    knobs.tokenBody = { access_token: "[REDACTED]", expires_in: 3600, installation_id: 555 };
    const opts = baseOpts();
    await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "exchange_shape");
    knobs.tokenBody = null;
  }
  // user_installations: listing endpoint fails (status, then transport).
  {
    const store = new FakeOAuthStore(); knobs.userStatus = 500;
    const opts = baseOpts();
    const err = await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "user_installations");
    assert.equal(err.installationId, "555");
    knobs.userStatus = 200; knobs.userThrows = true;
    await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "user_installations");
    knobs.userThrows = false;
  }
  // verify_installation: installation lookup fails.
  {
    const store = new FakeOAuthStore(); knobs.verifyStatus = 404;
    const opts = baseOpts();
    await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "verify_installation");
    knobs.verifyStatus = 200;
  }
  // verify_installation_mismatch: lookup answers a different id.
  {
    const store = new FakeOAuthStore(); knobs.verifyId = 666;
    const opts = baseOpts();
    const err = await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "verify_installation_mismatch");
    assert.equal(err.installationId, "555");
    knobs.verifyId = null;
  }
  // register_installation: store refuses the new registration.
  {
    const store = new FakeOAuthStore(); store.registerResult = false;
    const opts = baseOpts();
    await expectReason(async () => handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) }), "register_installation");
  }
  // Happy direct path: succeeds, binds, and stores tokens as before.
  {
    const store = new FakeOAuthStore();
    const opts = baseOpts();
    const out = await handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", state: await freshState(store, opts) });
    assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
    assert.equal(store.installations.get("tenant-a")?.installationId, "555");
  }
});

// ENC-1149: when neither the callback parameters nor the token
// exchange supplies an installation id, the user's installation list
// resolves it: exactly one listed installation connects, several fail
// ambiguous, none fails missing. Supplied ids keep the ENC-1145 gates.
void test("callback installation resolution: supplied ids verified, unsupplied id resolved from the user list (ENC-1149)", async () => {
  const { knobs, run, expectReason: expectCallbackReason, resetKnobs } = makeDirectCallbackHarness();
  const expectReason = (store: FakeOAuthStore, input: { code?: unknown; installationId?: unknown }, reason: string) =>
    expectCallbackReason(() => run(store, input), reason);
  const reset = (responseId: number | null, userIds: number[]) => { resetKnobs(); knobs.responseId = responseId; knobs.userIds = userIds; };
  // both-match: callback param and token response agree on 555.
  reset(555, [555]);
  {
    const store = new FakeOAuthStore();
    const out = await run(store, { installationId: "555" });
    assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
    assert.equal(store.installations.get("tenant-a")?.installationId, "555");
  }
  // both-mismatch: param says 666, token response says 555.
  reset(555, [555, 666]);
  await expectReason(new FakeOAuthStore(), { installationId: "666" }, "installation_id_mismatch");
  // single-verified: only the callback param supplies 555, and the
  // user list confirms it.
  reset(null, [555]);
  {
    const store = new FakeOAuthStore();
    const out = await run(store, { installationId: "555" });
    assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
    assert.equal(store.installations.get("tenant-a")?.installationId, "555");
  }
  // single-not-in-list: only the param supplies 444, absent from the
  // user list.
  reset(null, [555]);
  await expectReason(new FakeOAuthStore(), { installationId: "444" }, "user_installations_missing");
  // neither+one: no id from either source; the user's single listed
  // installation resolves the connection end to end.
  reset(null, [555]);
  {
    const store = new FakeOAuthStore();
    const out = await run(store, {});
    assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
    assert.equal(store.installations.get("tenant-a")?.installationId, "555");
    assert.equal(store.connections.get("tenant-a")?.status, "connected");
  }
  // neither+multiple: two listed installations cannot resolve the id.
  reset(null, [555, 666]);
  await expectReason(new FakeOAuthStore(), {}, "installation_id_ambiguous");
  // neither+none: an empty list leaves the id missing.
  reset(null, []);
  await expectReason(new FakeOAuthStore(), {}, "installation_id_missing");
  // supplied-on-page-2: the claimed id sits past page 1 of the user's
  // list; the full paged list still verifies it end to end.
  reset(null, [555]);
  knobs.userPages = [Array.from({ length: 100 }, (_, i) => 1000 + i), [555]];
  {
    const store = new FakeOAuthStore();
    const out = await run(store, { installationId: "555" });
    assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
    assert.equal(store.installations.get("tenant-a")?.installationId, "555");
    assert.deepEqual(knobs.userPagesRequested, [1, 2]);
  }
  // neither+page-2: page 1 carries only entries whose ids do not
  // normalize; the single usable installation sits on page 2 and
  // resolves the connection.
  reset(null, [555]);
  knobs.userPages = [Array.from({ length: 100 }, () => null), [555]];
  {
    const store = new FakeOAuthStore();
    const out = await run(store, {});
    assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
    assert.equal(store.installations.get("tenant-a")?.installationId, "555");
    assert.deepEqual(knobs.userPagesRequested, [1, 2]);
  }
  // unreconciled list: total_count promises more entries than the
  // pages deliver, so the callback fails closed as user_installations.
  reset(555, [555]);
  knobs.userTotalCount = 3;
  await expectReason(new FakeOAuthStore(), { installationId: "555" }, "user_installations");
});


// ENC-1147: startup refuses the shape that failed silently in
// production: GitHub OAuth fully configured (the daemon can mint
// connect URLs), no secret manager constructed.
void test("startup gate: oauth configured without a secret manager fails fast (ENC-1147)", () => {
  const configured = {
    oauthClientId: "Iv-test-client", oauthClientSecret: "test-client-secret", oauthStateSecret: STATE_SECRET,
    appId: "6089607", privateKeyPem: "test-app-private-key",
  };
  assert.throws(
    () => assertGitHubOAuthSecretManager(configured, undefined),
    /github oauth is fully configured \(client id and secret, state secret, app id, and app private key present\) but no secret manager is configured/,
  );
  // A constructed secret manager satisfies the gate.
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager(configured, new InMemorySecretManager()));
  // OAuth unconfigured (or only half configured) boots as before.
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({}, undefined));
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({ oauthClientId: "Iv-test-client" }, undefined));
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({ oauthClientSecret: "test-client-secret" }, undefined));
  // Client credentials alone cannot mint a connect URL (no state
  // secret, app id, or app key), so the gate stays open.
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({ oauthClientId: "Iv-test-client", oauthClientSecret: "test-client-secret" }, undefined));
  // The full shape minus any one field cannot mint either.
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({ ...configured, oauthStateSecret: undefined }, undefined));
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({ ...configured, appId: undefined }, undefined));
  assert.doesNotThrow(() => assertGitHubOAuthSecretManager({ ...configured, privateKeyPem: undefined }, undefined));
});

// ENC-1338: the connect URL is the app's installation flow. The slug
// resolves from the configured app id via GET /app and is cached for
// the process lifetime (a failed lookup evicts and retries); the
// signed state on that URL verifies through the unchanged callback,
// which completes registration from code + installation_id + state.
void test("connect URL: installation-flow shape, slug cached, callback with installation_id completes (ENC-1338)", async () => {
  const { knobs, baseOpts, resetKnobs } = makeDirectCallbackHarness();
  resetKnobs();
  const store = new FakeOAuthStore();
  const opts = { ...baseOpts(), appId: "7770007" };
  const url = await createGitHubConnectUrl(store, opts, tenantPrincipal("tenant-a"));
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "https:");
  assert.equal(parsed.host, "github.com");
  assert.equal(parsed.pathname, "/apps/enclave-test-app/installations/new");
  const state = parsed.searchParams.get("state");
  assert.ok(state, url);
  await createGitHubConnectUrl(store, opts, tenantPrincipal("tenant-a"));
  assert.equal(knobs.appSlugCalls, 1, "second mint reuses the cached slug");
  const out = await handleGitHubOAuthCallback(store, new InMemorySecretManager(), opts, { code: "code-555", installationId: "555", state });
  assert.deepEqual(out, { tenantId: "tenant-a", login: "tenant-a-org" });
  assert.equal(store.installations.get("tenant-a")?.installationId, "555");

  // A failed slug lookup rejects with a status-only message and does
  // not poison the cache: the next mint retries and succeeds.
  knobs.appStatus = 404;
  const retryOpts = { ...baseOpts(), appId: "7770008" };
  await assert.rejects(() => createGitHubConnectUrl(store, retryOpts, tenantPrincipal("tenant-a")), /github app lookup failed: HTTP 404/);
  knobs.appStatus = 200;
  const retryUrl = await createGitHubConnectUrl(store, retryOpts, tenantPrincipal("tenant-a"));
  assert.equal(new URL(retryUrl).pathname, "/apps/enclave-test-app/installations/new");
});
