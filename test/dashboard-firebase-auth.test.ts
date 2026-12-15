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
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { FirebaseIdTokenVerifier, type FirebaseJwk } from "../src/firebase-auth.js";

const PROJECT = "enclave-497101";
const KID = "test-kid";
const UID = "uid-tenant-1";
const PASSWORD = "owner-password-123";
const WAKE_TOKEN = "wake-machine-token-abc";
const MCP_TOKEN = "test-mcp-credential";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk: FirebaseJwk = {
  ...(publicKey.export({ format: "jwk", type: "public" }) as unknown as FirebaseJwk),
  kid: KID,
};

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function makeToken(payloadOverrides: Record<string, unknown> = {}, opts: { key?: KeyObject } = {}): string {
  const nowS = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: KID };
  const payload = {
    sub: UID,
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    exp: nowS + 3600,
    iat: nowS - 10,
    ...payloadOverrides,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  return `${input}.${signer.sign(opts.key ?? privateKey).toString("base64url")}`;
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
    const verifier = new FirebaseIdTokenVerifier({
      projectId: PROJECT,
      fetchJwks: async () => ({ keys: [jwk], maxAgeSec: 3600 }),
    });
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

test("dashboard firebase: credential separation holds on wake, mcp, and vault", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-firebase-sep-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const verifier = new FirebaseIdTokenVerifier({
      projectId: PROJECT,
      fetchJwks: async () => ({ keys: [jwk] }),
    });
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
