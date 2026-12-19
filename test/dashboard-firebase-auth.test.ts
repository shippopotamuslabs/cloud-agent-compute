// ENC-800 dashboard Firebase auth: exchange route, tenant-bound cookie
// sessions, Firebase Bearer resolution, and credential separation
// (Firebase tokens never unlock /api/wake, /mcp, or the vault endpoints;
// legacy password paths still bind the owner break-glass principal).
// Real RSA crypto with a stubbed JWKS; no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import {
  TEST_PASSWORD as PASSWORD,
  TEST_WAKE_TOKEN as WAKE_TOKEN,
  makeTestVerifier,
  makeTokenWithClaims,
  testJwk,
} from "./helpers/firebase-auth.js";
import { cleanupTestHarness, makeTestHarness } from "./helpers/dashboard-harness.js";
import { loginContentSecurityPolicy } from "../src/dashboard-client.js";
import { FIREBASE_WEB_CONFIG } from "../src/firebase-web-config.js";

const UID = "uid-tenant-1";
const MCP_TOKEN = "test-mcp-credential";

function makeToken(payloadOverrides: Record<string, unknown> = {}): string {
  return makeTokenWithClaims(payloadOverrides, { sub: UID });
}

function fakeReq(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

test("dashboard firebase: exchange binds a tenant cookie session; bearer and password principals resolve", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-firebase-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const verifier = makeTestVerifier();
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      wakeToken: WAKE_TOKEN,
      port: 0,
      firebaseVerifier: verifier,
      mcp: { server: new McpServer(daemon), token: MCP_TOKEN },
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const token = makeToken();

    // ---- exchange: valid token -> 200 {tenantId} + session cookie ----
    const exchange = await fetch(base + "/api/auth/firebase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken: token }),
    });
    assert.equal(exchange.status, 200);
    assert.deepEqual(await exchange.json(), { tenantId: UID });
    const setCookie = exchange.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /cac_token=[a-f0-9]{64}/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Max-Age=604800/);
    const cookie = setCookie.split(";")[0];

    // The cookie unlocks the API and resolves the tenant principal.
    const withCookie = await fetch(base + "/api/sessions", { headers: { cookie } });
    assert.equal(withCookie.status, 200);
    await withCookie.text();
    assert.deepEqual(
      await dash.resolvePrincipal(fakeReq({ cookie }), "/api/sessions"),
      { kind: "tenant", tenantId: UID, uid: UID },
    );

    // ---- exchange: invalid token -> 401 with reason only, no cookie ----
    const expired = makeToken({ exp: Math.floor(Date.now() / 1000) - 60 });
    const badExchange = await fetch(base + "/api/auth/firebase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken: expired }),
    });
    assert.equal(badExchange.status, 401);
    assert.equal(badExchange.headers.get("set-cookie"), null);
    const badBody = (await badExchange.json()) as { error: string };
    assert.match(badBody.error, /expired/);
    assert.doesNotMatch(JSON.stringify(badBody), /eyJ/);

    // ---- exchange: malformed bodies -> 400 ----
    const noToken = await fetch(base + "/api/auth/firebase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(noToken.status, 400);
    await noToken.text();
    const notJson = await fetch(base + "/api/auth/firebase", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    assert.equal(notJson.status, 400);
    await notJson.text();

    // ---- Firebase Bearer resolves the tenant principal; data still serves ----
    const withBearer = await fetch(base + "/api/sessions", {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(withBearer.status, 200);
    await withBearer.text();
    assert.deepEqual(
      await dash.resolvePrincipal(fakeReq({ authorization: `Bearer ${token}` }), "/api/sessions"),
      { kind: "tenant", tenantId: UID, uid: UID },
    );

    // ---- password login still binds owner break-glass ----
    const login = await fetch(base + "/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `password=${encodeURIComponent(PASSWORD)}`,
      redirect: "manual",
    });
    assert.equal(login.status, 302);
    const loginCookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(loginCookie.startsWith("cac_token="));
    assert.deepEqual(
      await dash.resolvePrincipal(fakeReq({ cookie: loginCookie }), "/api/sessions"),
      { kind: "owner-breakglass", tenantId: "test-tenant" },
    );

    // ---- legacy password-as-bearer still works and binds break-glass ----
    const byPassword = await fetch(base + "/api/sessions", {
      headers: { authorization: `Bearer ${PASSWORD}` },
    });
    assert.equal(byPassword.status, 200);
    await byPassword.text();
    assert.deepEqual(
      await dash.resolvePrincipal(fakeReq({ authorization: `Bearer ${PASSWORD}` }), "/api/sessions"),
      { kind: "owner-breakglass", tenantId: "test-tenant" },
    );
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard login page offers Google sign-in wired to the Firebase exchange, password form intact", { timeout: 60_000 }, async () => {
  const h = await makeTestHarness({
    dataDirPrefix: "cac-dash-login-sso-",
    tenantId: "test-tenant",
    mcpToken: MCP_TOKEN,
  });
  try {
    const res = await fetch(h.base + "/login");
    assert.equal(res.status, 200);
    // The login page carries a CSP that pins SDK scripts to this
    // origin plus the hash of its own inline sign-in module. Two
    // allowances are deliberate and pinned here so they cannot drift
    // silently: script-src names https://apis.google.com because
    // firebase-auth injects the gapi loader from that origin at
    // runtime (without it sign-in dies instantly; live bug, Dec 18
    // 2026, ENC-1044), and frame-src names the app authDomain
    // because firebase-auth embeds its /__/auth/iframe from there.
    // No wildcard and no gstatic origin appear anywhere: the SDK
    // itself stays same-origin and hash-verified.
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self' https:\/\/apis\.google\.com 'sha256-[A-Za-z0-9+/=]+'/);
    assert.match(csp, /frame-src https:\/\/enclave-497101\.firebaseapp\.com;/);
    assert.match(csp, /connect-src 'self' https:\/\/identitytoolkit\.googleapis\.com https:\/\/securetoken\.googleapis\.com/);
    assert.doesNotMatch(csp, /\*/);
    assert.doesNotMatch(csp, /gstatic/);
    assert.match(csp, /frame-ancestors 'none'/);
    const html = await res.text();
    // Google sign-in: button, Firebase web SDK served from this
    // origin, the project config, and the exchange call that binds
    // the session.
    assert.match(html, /id="google-signin"/);
    assert.match(html, /Sign in with Google/);
    assert.match(html, /\/assets\/firebase\/firebase-app\.js/);
    assert.match(html, /\/assets\/firebase\/firebase-auth\.js/);
    assert.doesNotMatch(html, /gstatic\.com/);
    assert.match(html, /signInWithPopup/);
    assert.match(html, /"projectId":"enclave-497101"/);
    assert.match(html, /fetch\("\/api\/auth\/firebase"/);
    // The Firebase session is memory-only and signed out once the ID
    // token is in hand; the dashboard cookie is the durable session.
    assert.match(html, /inMemoryPersistence/);
    assert.match(html, /signOut/);
    // The password fallback stays on the same page.
    assert.match(html, /<form method="post" action="\/login"/);
    assert.match(html, /name="password"/);
  } finally {
    await cleanupTestHarness(h);
  }
});

test("login CSP omits frame-src when authDomain is not a plain hostname", () => {
  // authDomain is interpolated into a header value; a value carrying
  // directive separators must never reach the header. The policy
  // omits frame-src instead, which refuses the auth iframe and
  // leaves the password login working.
  const hostile = loginContentSecurityPolicy({
    ...FIREBASE_WEB_CONFIG,
    authDomain: "evil.example; script-src *",
  });
  assert.doesNotMatch(hostile, /frame-src/);
  assert.doesNotMatch(hostile, /evil/);
  assert.match(hostile, /script-src 'self' https:\/\/apis\.google\.com/);
  const newline = loginContentSecurityPolicy({
    ...FIREBASE_WEB_CONFIG,
    authDomain: "enclave-497101.firebaseapp.com\r\nx-injected: 1",
  });
  assert.doesNotMatch(newline, /frame-src/);
  assert.doesNotMatch(newline, /x-injected/);
});

test("dashboard firebase: credential separation holds on wake, mcp, and vault", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-firebase-sep-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const verifier = makeTestVerifier(async () => ({ keys: [testJwk] }));
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      wakeToken: WAKE_TOKEN,
      port: 0,
      firebaseVerifier: verifier,
      mcp: { server: new McpServer(daemon), token: MCP_TOKEN },
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const token = makeToken();
    const fbBearer = { authorization: `Bearer ${token}` };

    // Firebase token on the wake feed -> 401 (wake token only).
    const wake = await fetch(base + "/api/wake", { headers: fbBearer });
    assert.equal(wake.status, 401, "Firebase token must not unlock /api/wake");
    await wake.text();
    const wakePost = await fetch(base + "/api/wake/999/delivered", { method: "POST", headers: fbBearer });
    assert.equal(wakePost.status, 401, "Firebase token must not unlock wake delivered");
    await wakePost.text();

    // Positive control: the wake token still works, unchanged.
    const wakeOk = await fetch(base + "/api/wake", { headers: { authorization: `Bearer ${WAKE_TOKEN}` } });
    assert.equal(wakeOk.status, 200);
    await wakeOk.text();

    // Firebase token on /mcp -> 401 (per-user MCP tokens are ENC-803).
    const mcp = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", ...fbBearer },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.equal(mcp.status, 401, "Firebase token must not unlock /mcp yet");
    await mcp.text();

    // Firebase token on the vault pull endpoint -> 401 (session credentials only).
    const vault = await fetch(base + "/api/vault/pull", {
      method: "POST",
      headers: { "content-type": "application/json", ...fbBearer },
      body: "{}",
    });
    assert.equal(vault.status, 401, "Firebase token must not unlock vault pull");
    await vault.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
