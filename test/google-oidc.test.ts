// ENC-1045 server-side Google sign-in: the OIDC authorization-code
// flow (transaction discipline, code exchange, Google ID-token
// verification, Firebase IdP exchange, principal construction) and
// the dashboard routes that carry it. Real RSA crypto with stubbed
// JWKS endpoints and fake upstream HTTP; no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import {
  GoogleIdTokenVerifier,
  GoogleOidcError,
  GoogleOidcFlow,
  type FirebaseIdpExchangerLike,
} from "../src/google-oidc.js";
import {
  TEST_FIREBASE_KID,
  TEST_PASSWORD as PASSWORD,
  b64url,
  makeTestVerifier,
  makeToken,
  makeTokenWithClaims,
  testJwk,
  testPrivateKey,
} from "./helpers/firebase-auth.js";

const CLIENT_ID = "123456789012-testclient.apps.googleusercontent.com";
const CLIENT_SECRET = "test-client-secret-not-real";
const REDIRECT_URI = "https://cac.example.test/auth/google/callback";
const UID = "uid-tenant-oidc";
const GOOGLE_SUB = "google-sub-123";

function mintGoogleToken(payloadOverrides: Record<string, unknown> = {}, key = testPrivateKey): string {
  const nowS = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: TEST_FIREBASE_KID };
  const payload = {
    sub: GOOGLE_SUB,
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    exp: nowS + 3600,
    iat: nowS - 10,
    email: "tenant@example.test",
    email_verified: true,
    ...payloadOverrides,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  return `${input}.${signer.sign(key).toString("base64url")}`;
}

interface FlowRig {
  flow: GoogleOidcFlow;
  setTokenEndpoint: (fn: (body: URLSearchParams) => { status: number; json: unknown }) => void;
  setExchanger: (fn: (googleIdToken: string) => Promise<string>) => void;
  advanceClock: (ms: number) => void;
}

function makeFlowRig(): FlowRig {
  let clock = Date.now();
  let tokenEndpoint: (body: URLSearchParams) => { status: number; json: unknown } = () => ({
    status: 400,
    json: { error: "invalid_grant" },
  });
  let exchangerFn: (googleIdToken: string) => Promise<string> = async () => makeToken(UID);
  const exchanger: FirebaseIdpExchangerLike = {
    exchangeGoogleIdToken: (t) => exchangerFn(t),
  };
  const flow = new GoogleOidcFlow({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    googleVerifier: new GoogleIdTokenVerifier({
      clientId: CLIENT_ID,
      fetchJwks: async () => ({ keys: [testJwk] }),
      now: () => clock,
    }),
    exchanger,
    firebaseVerifier: makeTestVerifier(),
    now: () => clock,
    fetchFn: async (_url, init) => {
      const body = new URLSearchParams(String((init as RequestInit).body ?? ""));
      assert.equal(body.get("grant_type"), "authorization_code");
      assert.equal(body.get("client_id"), CLIENT_ID);
      assert.equal(body.get("client_secret"), CLIENT_SECRET);
      assert.equal(body.get("redirect_uri"), REDIRECT_URI);
      assert.ok(body.get("code_verifier"), "PKCE verifier must ride the exchange");
      const out = tokenEndpoint(body);
      return new Response(JSON.stringify(out.json), {
        status: out.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return {
    flow,
    setTokenEndpoint: (fn) => {
      tokenEndpoint = fn;
    },
    setExchanger: (fn) => {
      exchangerFn = fn;
    },
    advanceClock: (ms) => {
      clock += ms;
    },
  };
}

/** Begin a flow and arm the token endpoint to return a Google token carrying the transaction nonce. */
function beginArmed(rig: FlowRig, googleOverrides: Record<string, unknown> = {}): { state: string; transactionId: string } {
  const begun = rig.flow.begin();
  const url = new URL(begun.location);
  const state = url.searchParams.get("state") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  assert.ok(state && nonce);
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(url.searchParams.get("code_challenge"));
  rig.setTokenEndpoint((body) => {
    assert.equal(body.get("code"), "the-code");
    return { status: 200, json: { id_token: mintGoogleToken({ nonce, ...googleOverrides }) } };
  });
  return { state, transactionId: begun.transactionId };
}

async function expectReason(promise: Promise<unknown>, reason: string): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof GoogleOidcError, `expected GoogleOidcError, got ${String(err)}`);
    assert.equal(err.reason, reason);
    return true;
  });
}

test("google oidc flow: verified Google identity binds the tenant principal; admin claim binds the operator", async () => {
  const rig = makeFlowRig();
  const tenantTx = beginArmed(rig);
  const tenant = await rig.flow.complete({ code: "the-code", state: tenantTx.state, transactionId: tenantTx.transactionId });
  assert.deepEqual(tenant, { kind: "tenant", tenantId: UID, uid: UID });

  rig.setExchanger(async () => makeTokenWithClaims({ admin: true }, { sub: UID }));
  const adminTx = beginArmed(rig);
  const operator = await rig.flow.complete({ code: "the-code", state: adminTx.state, transactionId: adminTx.transactionId });
  assert.deepEqual(operator, { kind: "operator", tenantId: UID, uid: UID });

  // A truthy non-boolean admin claim stays a tenant principal.
  rig.setExchanger(async () => makeTokenWithClaims({ admin: "true" }, { sub: UID }));
  const stringTx = beginArmed(rig);
  const stillTenant = await rig.flow.complete({ code: "the-code", state: stringTx.state, transactionId: stringTx.transactionId });
  assert.equal(stillTenant.kind, "tenant");
});

test("google oidc flow: transaction discipline (single-use, expiry, browser binding, missing code)", async () => {
  const rig = makeFlowRig();

  // Single-use: a completed state cannot replay.
  const once = beginArmed(rig);
  await rig.flow.complete({ code: "the-code", state: once.state, transactionId: once.transactionId });
  await expectReason(
    rig.flow.complete({ code: "the-code", state: once.state, transactionId: once.transactionId }),
    "state-unknown",
  );

  // A failed attempt consumes the transaction too.
  const failed = beginArmed(rig);
  await expectReason(
    rig.flow.complete({ code: "the-code", state: failed.state, transactionId: "wrong-transaction" }),
    "transaction-mismatch",
  );
  await expectReason(
    rig.flow.complete({ code: "the-code", state: failed.state, transactionId: failed.transactionId }),
    "state-unknown",
  );

  // Expired transaction.
  const stale = beginArmed(rig);
  rig.advanceClock(10 * 60 * 1000 + 1);
  await expectReason(
    rig.flow.complete({ code: "the-code", state: stale.state, transactionId: stale.transactionId }),
    "state-expired",
  );

  // Unknown state and missing code.
  await expectReason(rig.flow.complete({ code: "the-code", state: "nope", transactionId: "x" }), "state-unknown");
  const noCode = beginArmed(rig);
  await expectReason(rig.flow.complete({ state: noCode.state, transactionId: noCode.transactionId }), "code-missing");
});

test("google oidc flow: upstream failures refuse with shape-only reasons", async () => {
  const rig = makeFlowRig();

  // Bad code: the token endpoint refuses the exchange.
  const badCode = rig.flow.begin();
  const badState = new URL(badCode.location).searchParams.get("state") ?? "";
  await expectReason(
    rig.flow.complete({ code: "bad-code", state: badState, transactionId: badCode.transactionId }),
    "exchange-failed",
  );

  // Wrong audience on the Google token.
  const wrongAud = beginArmed(rig, { aud: "someone-elses-client" });
  await expectReason(
    rig.flow.complete({ code: "the-code", state: wrongAud.state, transactionId: wrongAud.transactionId }),
    "wrong-audience",
  );

  // Nonce mismatch: token minted for a different transaction nonce.
  const nonceTx = rig.flow.begin();
  const nonceState = new URL(nonceTx.location).searchParams.get("state") ?? "";
  rig.setTokenEndpoint(() => ({ status: 200, json: { id_token: mintGoogleToken({ nonce: "another-nonce" }) } }));
  await expectReason(
    rig.flow.complete({ code: "the-code", state: nonceState, transactionId: nonceTx.transactionId }),
    "nonce-mismatch",
  );

  // The IdP exchange cannot resolve the identity.
  rig.setExchanger(async () => {
    throw new Error("upstream said no, with details that must not leak");
  });
  const unresolved = beginArmed(rig);
  await expectReason(
    rig.flow.complete({ code: "the-code", state: unresolved.state, transactionId: unresolved.transactionId }),
    "identity-unresolved",
  );
});

test("google oidc flow: the transaction store is bounded and begin reports the transaction TTL", async () => {
  let mintedNonce = "";
  const capped = new GoogleOidcFlow({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    googleVerifier: new GoogleIdTokenVerifier({
      clientId: CLIENT_ID,
      fetchJwks: async () => ({ keys: [testJwk] }),
    }),
    exchanger: { exchangeGoogleIdToken: async () => makeToken(UID) },
    firebaseVerifier: makeTestVerifier(),
    maxTransactions: 2,
    transactionTtlMs: 42_000,
    fetchFn: async () =>
      new Response(JSON.stringify({ id_token: mintGoogleToken({ nonce: mintedNonce }) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const first = capped.begin();
  assert.equal(first.transactionTtlMs, 42_000);
  capped.begin();
  assert.throws(
    () => capped.begin(),
    (err: unknown) => err instanceof GoogleOidcError && err.reason === "transaction-store-full",
  );
  // Consuming one transaction frees its slot for the next begin().
  const firstUrl = new URL(first.location);
  mintedNonce = firstUrl.searchParams.get("nonce") ?? "";
  await capped.complete({
    code: "the-code",
    state: firstUrl.searchParams.get("state") ?? "",
    transactionId: first.transactionId,
  });
  const third = capped.begin();
  assert.ok(third.location);
  // The default TTL is ten minutes when the option is not overridden.
  const rig = makeFlowRig();
  assert.equal(rig.flow.begin().transactionTtlMs, 10 * 60 * 1000);
});

test("google id token verifier: signature and expiry discipline", async () => {
  const verifier = new GoogleIdTokenVerifier({
    clientId: CLIENT_ID,
    fetchJwks: async () => ({ keys: [testJwk] }),
  });
  const claims = await verifier.verify(mintGoogleToken({ nonce: "n" }));
  assert.equal(claims.sub, GOOGLE_SUB);

  const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  await expectReason(verifier.verify(mintGoogleToken({}, otherKey)), "bad-signature");
  await expectReason(verifier.verify(mintGoogleToken({ exp: Math.floor(Date.now() / 1000) - 60 })), "expired");
  await expectReason(verifier.verify(mintGoogleToken({ iss: "https://evil.example" })), "wrong-issuer");
});

test("dashboard google oidc routes: start redirects with PKCE, callback binds the session, forged state refuses", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-oidc-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const rig = makeFlowRig();
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      port: 0,
      firebaseVerifier: makeTestVerifier(),
      googleOidc: rig.flow,
      mcp: { server: new McpServer(daemon), token: "test-mcp-credential" },
    });
    const base = `http://127.0.0.1:${dash.port}`;

    // ---- start: 302 to Google with the flow parameters + tx cookie ----
    const start = await fetch(base + "/auth/google/start", { redirect: "manual" });
    assert.equal(start.status, 302);
    const location = new URL(start.headers.get("location") ?? "");
    assert.equal(location.origin + location.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(location.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(location.searchParams.get("redirect_uri"), REDIRECT_URI);
    assert.equal(location.searchParams.get("response_type"), "code");
    assert.equal(location.searchParams.get("scope"), "openid email profile");
    assert.equal(location.searchParams.get("code_challenge_method"), "S256");
    const state = location.searchParams.get("state") ?? "";
    const nonce = location.searchParams.get("nonce") ?? "";
    assert.ok(state && nonce);
    const txCookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(txCookie.startsWith("cac_oidc_tx="));
    assert.match(start.headers.get("set-cookie") ?? "", /HttpOnly/);
    assert.match(start.headers.get("set-cookie") ?? "", /SameSite=Lax/);
    // The cookie Max-Age comes from the flow's transaction TTL
    // (ten minutes by default): one source of truth in the flow.
    assert.match(start.headers.get("set-cookie") ?? "", /Max-Age=600/);
    await start.text();

    // ---- callback: session cookie bound to the tenant principal ----
    rig.setTokenEndpoint(() => ({ status: 200, json: { id_token: mintGoogleToken({ nonce }) } }));
    const callback = await fetch(`${base}/auth/google/callback?code=the-code&state=${state}`, {
      headers: { cookie: txCookie },
      redirect: "manual",
    });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get("location"), "/");
    const sessionCookie = (callback.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(sessionCookie.startsWith("cac_token="));
    await callback.text();
    assert.deepEqual(
      await dash.resolvePrincipal({ headers: { cookie: sessionCookie } } as unknown as IncomingMessage, "/api/sessions"),
      { kind: "tenant", tenantId: UID, uid: UID },
    );

    // ---- forged state: generic login error, no session ----
    const forged = await fetch(`${base}/auth/google/callback?code=the-code&state=forged-state`, {
      headers: { cookie: txCookie },
      redirect: "manual",
    });
    assert.equal(forged.status, 401);
    assert.equal(forged.headers.get("set-cookie")?.includes("cac_token="), false);
    const forgedHtml = await forged.text();
    assert.match(forgedHtml, /Google sign-in did not finish\. Try again, or use the dashboard password\./);
    assert.doesNotMatch(forgedHtml, /state-unknown/);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard google oidc routes: a failed callback renders the overridden Firebase project config", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-oidc-config-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    const rig = makeFlowRig();
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      port: 0,
      firebaseVerifier: makeTestVerifier(),
      googleOidc: rig.flow,
      firebaseWebConfig: {
        apiKey: "test-api-key-not-real",
        authDomain: "override-project-123.firebaseapp.com",
        projectId: "override-project-123",
        appId: "1:123:web:override",
      },
      mcp: { server: new McpServer(daemon), token: "test-mcp-credential" },
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const forged = await fetch(`${base}/auth/google/callback?code=the-code&state=forged-state`, {
      redirect: "manual",
    });
    assert.equal(forged.status, 401);
    const csp = forged.headers.get("content-security-policy") ?? "";
    assert.match(csp, /frame-src https:\/\/override-project-123\.firebaseapp\.com;/);
    assert.doesNotMatch(csp, /enclave-497101/);
    const html = await forged.text();
    assert.match(html, /override-project-123/);
    assert.doesNotMatch(html, /enclave-497101/);
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard google oidc routes: unconfigured flow 404s both routes", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-dash-oidc-off-"));
  const daemon = new Daemon({ dataDir, tenantId: "test-tenant" });
  daemon.start();
  let dash: RunningDashboard | null = null;
  try {
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      port: 0,
      firebaseVerifier: makeTestVerifier(),
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const start = await fetch(base + "/auth/google/start", { redirect: "manual" });
    assert.equal(start.status, 404);
    await start.text();
    const callback = await fetch(base + "/auth/google/callback?code=x&state=y", { redirect: "manual" });
    assert.equal(callback.status, 404);
    await callback.text();
  } finally {
    if (dash) await dash.close();
    await daemon.shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
