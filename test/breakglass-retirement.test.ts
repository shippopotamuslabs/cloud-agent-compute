// ENC-1044 break-glass retirement preparation.
//  (a) Dashboard admin sign-in: verified Firebase claims carrying the
//      admin custom claim build the dashboard-scoped operator
//      principal and unlock the operator surfaces (ENC-1005 Admin
//      APIs, the /admin shell, the system surface). Verified claims
//      with no admin claim build a tenant principal only, and admin
//      surfaces answer 404, byte-identical to an unknown route.
//      Forged tokens are refused on every path.
//  (b) Bearer retirement flag: with CAC_BREAKGLASS_BEARER_MODE=retire
//      resolved into the MCP mount, the legacy bearer with no tenant
//      assertion is refused before any tool runs; bearer + valid
//      gateway assertion still executes as the asserted tenant;
//      per-user tokens are untouched. The flag defaults off, and the
//      default mount keeps the direct break-glass path exactly as
//      before.
//  (c) Config resolution for the flag: env mode, cac.json field,
//      default, and the invalid-mode config error.

import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { loadConfig, formatRedactedConfig } from "../src/config.js";
import { tenantPrincipal } from "../src/principal.js";
import {
  CAC_ASSERTION_HEADER_NAME,
  type AssertionKeyring,
} from "../src/tenant-assertion.js";
import {
  TEST_ASSERTION_SECRET,
  craftAssertion,
} from "./helpers/tenant-assertion.js";
import {
  TEST_PASSWORD as PASSWORD,
  TEST_WAKE_TOKEN as WAKE_TOKEN,
  makeTestVerifier,
  makeTokenWithClaims,
} from "./helpers/firebase-auth.js";

const ADMIN_UID = "uid-operator-1";
const TENANT_UID = "uid-tenant-9";
const MCP_TOKEN = "test-mcp-credential";
const CURRENT_SECRET = TEST_ASSERTION_SECRET;
const KEYRING: AssertionKeyring = { current: { kid: "k1", secret: CURRENT_SECRET } };

function fakeReq(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage;
}

interface Rig {
  base: string;
  daemon: Daemon;
  dash: RunningDashboard;
  cleanup: () => Promise<void>;
}

async function startRig(opts: { breakglassBearerRetired?: boolean } = {}): Promise<Rig> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-enc1044-"));
  const daemon = new Daemon({ dataDir, tenantId: "owner-tenant" });
  daemon.start();
  const dash = await startDashboard(daemon, {
    passwordHash: await hashPassword(PASSWORD),
    wakeToken: WAKE_TOKEN,
    port: 0,
    firebaseVerifier: makeTestVerifier(),
    mcp: {
      server: new McpServer(daemon),
      token: MCP_TOKEN,
      assertionKeyring: KEYRING,
      breakglassBearerRetired: opts.breakglassBearerRetired ?? false,
    },
  });
  return {
    base: `http://127.0.0.1:${dash.port}`,
    daemon,
    dash,
    cleanup: async () => {
      await dash.close();
      await daemon.shutdown();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test(
  "dashboard admin sign-in: admin claim builds the operator principal and unlocks admin surfaces",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig();
    try {
      const adminToken = makeTokenWithClaims({ admin: true }, { sub: ADMIN_UID });
      const adminBearer = { authorization: `Bearer ${adminToken}` };

      // Bearer resolution: operator principal, uid === tenantId.
      assert.deepEqual(await rig.dash.resolvePrincipal(fakeReq(adminBearer), "/api/admin/tenants"), {
        kind: "operator",
        tenantId: ADMIN_UID,
        uid: ADMIN_UID,
      });

      // Admin APIs serve the operator principal.
      for (const path of ["/api/admin/tenants", "/api/admin/rate-card", "/api/admin/vault-status", "/api/admin/reconciler"]) {
        const r = await fetch(rig.base + path, { headers: adminBearer });
        assert.equal(r.status, 200, `${path} serves the operator principal`);
        await r.text();
      }

      // The /admin shell and the system surface serve the operator.
      const shell = await fetch(rig.base + "/admin", { headers: adminBearer });
      assert.equal(shell.status, 200, "/admin shell serves the operator principal");
      await shell.text();
      const system = await fetch(rig.base + "/api/system", { headers: adminBearer });
      assert.equal(system.status, 200, "/api/system serves the operator principal");
      await system.text();

      // The account surface reports the operator kind.
      const account = await fetch(rig.base + "/api/account", { headers: adminBearer });
      assert.equal(account.status, 200);
      const accountBody = (await account.json()) as { kind: string; tenantId: string; entitlement: string };
      assert.equal(accountBody.kind, "operator");
      assert.equal(accountBody.tenantId, ADMIN_UID);
      // The admin claim grants the operator surfaces only: the spend
      // gate still evaluates the operator as its own tenant (this rig
      // has no entitlement client, so the verdict is "unavailable"),
      // never the break-glass bypass verdict.
      assert.equal(accountBody.entitlement, "unavailable");

      // Exchange: the session cookie binds the operator principal and
      // carries admin access for the session.
      const exchange = await fetch(rig.base + "/api/auth/firebase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: adminToken }),
      });
      assert.equal(exchange.status, 200);
      assert.deepEqual(await exchange.json(), { tenantId: ADMIN_UID });
      const cookie = (exchange.headers.get("set-cookie") ?? "").split(";")[0];
      assert.ok(cookie.startsWith("cac_token="));
      assert.deepEqual(await rig.dash.resolvePrincipal(fakeReq({ cookie }), "/api/admin/tenants"), {
        kind: "operator",
        tenantId: ADMIN_UID,
        uid: ADMIN_UID,
      });
      const viaCookie = await fetch(rig.base + "/api/admin/tenants", { headers: { cookie } });
      assert.equal(viaCookie.status, 200, "operator cookie session reaches admin APIs");
      await viaCookie.text();
    } finally {
      await rig.cleanup();
    }
  },
);

test(
  "dashboard admin sign-in: no admin claim means tenant principal only and 404 on admin surfaces",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig();
    try {
      const tenantToken = makeTokenWithClaims({}, { sub: TENANT_UID });
      const tenantBearer = { authorization: `Bearer ${tenantToken}` };

      assert.deepEqual(await rig.dash.resolvePrincipal(fakeReq(tenantBearer), "/api/sessions"), {
        kind: "tenant",
        tenantId: TENANT_UID,
        uid: TENANT_UID,
      });

      // Admin surfaces answer 404, byte-identical to an unknown route:
      // the surface reads as absent, never as forbidden.
      const unknown = await fetch(rig.base + "/api/definitely-not-a-route", { headers: tenantBearer });
      assert.equal(unknown.status, 404);
      const unknownBody = await unknown.text();
      for (const path of ["/api/admin/tenants", "/api/admin/rate-card", "/api/admin/vault-status", "/api/admin/reconciler", "/api/system", "/admin"]) {
        const r = await fetch(rig.base + path, { headers: tenantBearer });
        assert.equal(r.status, 404, `${path} 404s for a tenant principal`);
        assert.equal(await r.text(), unknownBody, `${path} matches the unknown-route answer byte for byte`);
      }
      // The budget mutation falls through to the same answer an
      // unknown POST API route receives (the handler's 405), body
      // byte-identical, and applies nothing.
      const unknownPost = await fetch(rig.base + "/api/definitely-not-a-route", {
        method: "POST",
        headers: { "content-type": "application/json", ...tenantBearer },
        body: JSON.stringify({ bytes: 12345 }),
      });
      const budget = await fetch(rig.base + "/api/admin/budget", {
        method: "POST",
        headers: { "content-type": "application/json", ...tenantBearer },
        body: JSON.stringify({ bytes: 12345 }),
      });
      assert.equal(budget.status, unknownPost.status, "tenant POST budget matches the unknown POST answer");
      assert.equal(await budget.text(), await unknownPost.text(), "tenant POST budget body byte-identical to unknown POST");
      assert.equal(rig.daemon.getTenantEventBudgetBytes(), null, "tenant POST budget did not apply");

      // The tenant's own surfaces still serve.
      const sessions = await fetch(rig.base + "/api/sessions", { headers: tenantBearer });
      assert.equal(sessions.status, 200);
      await sessions.text();
      const account = await fetch(rig.base + "/api/account", { headers: tenantBearer });
      assert.equal(((await account.json()) as { kind: string }).kind, "tenant");

      // A truthy stand-in for the claim (the string "true") stays a
      // tenant principal: the claim check is a strict boolean true.
      const stringClaimToken = makeTokenWithClaims({ admin: "true" }, { sub: TENANT_UID });
      assert.deepEqual(
        await rig.dash.resolvePrincipal(fakeReq({ authorization: `Bearer ${stringClaimToken}` }), "/api/sessions"),
        { kind: "tenant", tenantId: TENANT_UID, uid: TENANT_UID },
      );
    } finally {
      await rig.cleanup();
    }
  },
);

test(
  "dashboard admin sign-in: forged or absent tokens are refused",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig();
    try {
      // Forged: admin claim present, signature from an attacker key.
      const attacker = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const forged = makeTokenWithClaims({ admin: true }, { sub: ADMIN_UID, key: attacker.privateKey });

      const exchange = await fetch(rig.base + "/api/auth/firebase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: forged }),
      });
      assert.equal(exchange.status, 401, "forged admin token refused at exchange");
      assert.equal(exchange.headers.get("set-cookie"), null);
      await exchange.text();

      const viaBearer = await fetch(rig.base + "/api/admin/tenants", {
        headers: { authorization: `Bearer ${forged}` },
      });
      assert.equal(viaBearer.status, 401, "forged admin token refused as a bearer");
      await viaBearer.text();
      assert.equal(
        await rig.dash.resolvePrincipal(fakeReq({ authorization: `Bearer ${forged}` }), "/api/admin/tenants"),
        null,
      );

      // Absent credential: refused.
      const absent = await fetch(rig.base + "/api/admin/tenants");
      assert.equal(absent.status, 401);
      await absent.text();
    } finally {
      await rig.cleanup();
    }
  },
);

function rpc(
  rig: Rig,
  body: unknown,
  opts: { credential?: string; assertion?: string } = {},
): Promise<Response> {
  return fetch(rig.base + "/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(opts.credential ? { authorization: `Bearer ${opts.credential}` } : {}),
      ...(opts.assertion ? { [CAC_ASSERTION_HEADER_NAME]: opts.assertion } : {}),
    },
    body: JSON.stringify(body),
  });
}

test(
  "bearer retirement flag: bearer without assertion is refused, assertion and per-user paths work",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig({ breakglassBearerRetired: true });
    try {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

      // Bearer + no assertion + flag set: refused before any tool runs.
      const direct = await rpc(rig, list, { credential: MCP_TOKEN });
      assert.equal(direct.status, 401);
      assert.equal(((await direct.json()) as { error: string }).error, "breakglass_bearer_retired");

      // Bearer + invalid assertion: refused with the assertion code, as before.
      const badAssertion = await rpc(rig, list, {
        credential: MCP_TOKEN,
        assertion: craftAssertion({ sub: "sean-tenant", secret: "forged-secret" }),
      });
      assert.equal(badAssertion.status, 401);
      assert.equal(((await badAssertion.json()) as { error: string }).error, "assertion_bad_signature");

      // Bearer + valid assertion: executes as the asserted tenant. This
      // is the replacement path for the owner's own MCP access.
      const gatewayList = await rpc(rig, list, {
        credential: MCP_TOKEN,
        assertion: craftAssertion({ sub: "sean-tenant" }),
      });
      assert.equal(gatewayList.status, 200, "gateway assertion call works with the flag set");
      const listBody = (await gatewayList.json()) as { result: { tools: { name: string }[] } };
      assert.ok(listBody.result.tools.some((t) => t.name === "session.create"));

      const gatewayCall = await rpc(
        rig,
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "session.list", arguments: {} } },
        { credential: MCP_TOKEN, assertion: craftAssertion({ sub: "sean-tenant" }) },
      );
      assert.equal(gatewayCall.status, 200, "gateway assertion tool call works with the flag set");
      const callBody = (await gatewayCall.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      assert.notEqual(callBody.result.isError, true, callBody.result.content?.[0]?.text);
      assert.deepEqual(JSON.parse(callBody.result.content[0].text), [], "the asserted tenant lists its own (empty) sessions");

      // Per-user token with no assertion: untouched by the flag.
      const minted = rig.daemon.createMcpToken(tenantPrincipal("tenant-a"), "retirement regression");
      const perUser = await rpc(rig, list, { credential: minted.token });
      assert.equal(perUser.status, 200, "per-user token works with the flag set");
      await perUser.text();
    } finally {
      await rig.cleanup();
    }
  },
);

test(
  "bearer retirement flag: default mount keeps the direct break-glass path",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig();
    try {
      const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };
      const direct = await rpc(rig, list, { credential: MCP_TOKEN });
      assert.equal(direct.status, 200, "flag unset: bearer with no assertion still resolves break-glass");
      const body = (await direct.json()) as { result: { tools: { name: string }[] } };
      assert.ok(body.result.tools.some((t) => t.name === "session.create"));
    } finally {
      await rig.cleanup();
    }
  },
);

test("breakglass config: mode env, cac.json field, default, and invalid mode", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-enc1044-cfg-"));
  try {
    // Default: current behavior, break-glass allowed.
    const dflt = loadConfig({ cwd, env: {} });
    assert.equal(dflt.http.breakglassBearerMode, "allow");
    assert.equal(
      (formatRedactedConfig(dflt).http as Record<string, unknown>).breakglassBearerMode,
      "allow",
    );

    // Env mode retires; the cac.json field carries the same enum, and
    // the env var wins over the file.
    assert.equal(
      loadConfig({ cwd, env: { CAC_BREAKGLASS_BEARER_MODE: "retire" } }).http.breakglassBearerMode,
      "retire",
    );
    writeFileSync(join(cwd, "cac.json"), JSON.stringify({ http: { breakglassBearerMode: "retire" } }));
    assert.equal(loadConfig({ cwd, env: {} }).http.breakglassBearerMode, "retire", "cac.json field retires");
    assert.equal(
      loadConfig({ cwd, env: { CAC_BREAKGLASS_BEARER_MODE: "allow" } }).http.breakglassBearerMode,
      "allow",
      "env mode allow overrides the cac.json field",
    );

    // An unknown mode is a config error from either source, never a
    // silent default.
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_BREAKGLASS_BEARER_MODE: "sometimes" } }),
      /CAC_BREAKGLASS_BEARER_MODE must be "retire" or "allow"/,
    );
    writeFileSync(join(cwd, "cac.json"), JSON.stringify({ http: { breakglassBearerMode: "sometimes" } }));
    assert.throws(
      () => loadConfig({ cwd, env: {} }),
      /CAC_BREAKGLASS_BEARER_MODE must be "retire" or "allow"/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test(
  "dashboard admin sign-in: the wake feed stays in its own credential domain",
  { timeout: 60_000 },
  async () => {
    const rig = await startRig();
    try {
      const adminToken = makeTokenWithClaims({ admin: true }, { sub: ADMIN_UID });
      const adminBearer = { authorization: `Bearer ${adminToken}` };

      // Admin-claim bearer on the wake routes: refused, like a tenant.
      const wake = await fetch(rig.base + "/api/wake", { headers: adminBearer });
      assert.equal(wake.status, 401, "admin-claim bearer must not unlock /api/wake");
      await wake.text();
      const delivered = await fetch(rig.base + "/api/wake/999/delivered", {
        method: "POST",
        headers: adminBearer,
      });
      assert.equal(delivered.status, 401, "admin-claim bearer must not unlock wake delivered");
      await delivered.text();

      // Admin-claim cookie session (the exchange binding): refused too.
      const exchange = await fetch(rig.base + "/api/auth/firebase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idToken: adminToken }),
      });
      assert.equal(exchange.status, 200);
      await exchange.text();
      const cookie = (exchange.headers.get("set-cookie") ?? "").split(";")[0];
      const wakeCookie = await fetch(rig.base + "/api/wake", { headers: { cookie } });
      assert.equal(wakeCookie.status, 401, "admin-claim cookie session must not unlock /api/wake");
      await wakeCookie.text();

      // Positive control: the wake token still works, unchanged.
      const wakeOk = await fetch(rig.base + "/api/wake", {
        headers: { authorization: `Bearer ${WAKE_TOKEN}` },
      });
      assert.equal(wakeOk.status, 200);
      await wakeOk.text();
    } finally {
      await rig.cleanup();
    }
  },
);
