// ENC-804: operator/tenant split on the dashboard. /api/system is
// operator-only (owner break-glass); a tenant principal receives the
// same 404 answer as an unknown route. /api/account returns the acting
// identity kind plus the entitlement gate verdict without granting spend.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSign, generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { Daemon } from "../src/daemon.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { FirebaseIdTokenVerifier, type FirebaseJwk } from "../src/firebase-auth.js";
import { tenantPrincipal } from "../src/principal.js";
import {
  EntitlementGate,
  type EntitlementClient,
  type EntitlementResult,
} from "../src/entitlement.js";
import type { SessionEvent } from "../src/types.js";

const PROJECT = "enclave-497101";
const KID = "test-kid";
const OWNER_TENANT = "owner-tenant";
const PASSWORD = "owner-password-123";
const WAKE_TOKEN = "wake-machine-token-abc";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk: FirebaseJwk = {
  ...(publicKey.export({ format: "jwk", type: "public" }) as unknown as FirebaseJwk),
  kid: KID,
};

function b64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function makeToken(sub: string, opts: { key?: KeyObject } = {}): string {
  const nowS = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: KID };
  const payload = {
    sub,
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    exp: nowS + 3600,
    iat: nowS - 10,
  };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  return `${input}.${signer.sign(opts.key ?? privateKey).toString("base64url")}`;
}

interface Harness {
  daemon: Daemon;
  dataDir: string;
  dash: RunningDashboard;
  base: string;
  asA: { authorization: string };
  asB: { authorization: string };
  asOwner: { authorization: string };
  asWake: { authorization: string };
}

async function makeHarness(gate: EntitlementGate): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-account804-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: OWNER_TENANT,
    entitlementGate: gate,
    vaultEnv: { CAC_VAULT_ALPHA: "alpha-value" },
  });
  daemon.start();
  const verifier = new FirebaseIdTokenVerifier({
    projectId: PROJECT,
    fetchJwks: async () => ({ keys: [jwk], maxAgeSec: 3600 }),
  });
  const dash = await startDashboard(daemon, {
    passwordHash: await hashPassword(PASSWORD),
    wakeToken: WAKE_TOKEN,
    port: 0,
    firebaseVerifier: verifier,
  });
  return {
    daemon,
    dataDir,
    dash,
    base: `http://127.0.0.1:${dash.port}`,
    asA: { authorization: `Bearer ${makeToken("tenant-a")}` },
    asB: { authorization: `Bearer ${makeToken("tenant-b")}` },
    asOwner: { authorization: `Bearer ${PASSWORD}` },
    asWake: { authorization: `Bearer ${WAKE_TOKEN}` },
  };
}

async function cleanup(h: Harness): Promise<void> {
  await h.dash.close();
  await h.daemon.shutdown();
  rmSync(h.dataDir, { recursive: true, force: true });
}

function fakeGate(answer: EntitlementResult): EntitlementGate {
  const client: EntitlementClient = { check: async () => answer };
  return new EntitlementGate({ client });
}

function seedSession(daemon: Daemon, tenantId: string, sessionId: string): void {
  daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: sessionId,
    environment: "default",
    project: `proj-${sessionId.slice(0, 8)}`,
    provider: "local",
    provider_ref: null,
    workdir: `/tmp/${sessionId}`,
    kind: "run",
  });
  const ev: SessionEvent = {
    tenant_id: tenantId,
    session_id: sessionId,
    seq: 1,
    type: "session.created",
    ts: new Date().toISOString(),
    payload: { environment: "default", project: "p", provider: "local", kind: "run" },
  };
  daemon.store.appendEvent(ev);
}

test("account804 entitlement gate status: override, definitive cache, unavailable retry, operator", async () => {
  const tenantA = tenantPrincipal("tenant-a");

  // Operator override uid: entitled with no client configured.
  assert.equal(await new EntitlementGate({ overrideUids: ["tenant-a"] }).status(tenantA), "entitled");

  // No client configured: unavailable.
  assert.equal(await new EntitlementGate({}).status(tenantA), "unavailable");

  // Definitive answers cache: one client call serves repeated reads.
  let calls = 0;
  const definitive = new EntitlementGate({
    client: {
      check: async () => {
        calls += 1;
        return "entitled";
      },
    },
  });
  assert.equal(await definitive.status(tenantA), "entitled");
  assert.equal(await definitive.status(tenantA), "entitled");
  assert.equal(calls, 1);

  // Unavailable is never cached: every read retries the client.
  calls = 0;
  const flaky = new EntitlementGate({
    client: {
      check: async () => {
        calls += 1;
        return "unavailable";
      },
    },
  });
  assert.equal(await flaky.status(tenantA), "unavailable");
  assert.equal(await flaky.status(tenantA), "unavailable");
  assert.equal(calls, 2);

  // Not-entitled caches too, and a throwing client reads unavailable.
  calls = 0;
  const denied = new EntitlementGate({
    client: {
      check: async () => {
        calls += 1;
        return "not-entitled";
      },
    },
  });
  assert.equal(await denied.status(tenantA), "not-entitled");
  assert.equal(await denied.status(tenantA), "not-entitled");
  assert.equal(calls, 1);
  const throwing = new EntitlementGate({
    client: {
      check: async () => {
        throw new Error("client down");
      },
    },
  });
  assert.equal(await throwing.status(tenantA), "unavailable");
});

test("account804 system gate: tenant 404 byte-identical to unknown route; operator keeps payload", { timeout: 60_000 }, async () => {
  const h = await makeHarness(fakeGate("entitled"));
  try {
    const sidA = randomUUID();
    seedSession(h.daemon, "tenant-a", sidA);

    const systemTenant = await fetch(h.base + "/api/system", { headers: h.asA });
    const systemTenantBody = await systemTenant.text();
    const unknownTenant = await fetch(h.base + "/api/definitely-not-a-route-enc804", { headers: h.asA });
    const unknownTenantBody = await unknownTenant.text();
    assert.equal(systemTenant.status, 404);
    assert.equal(unknownTenant.status, 404);
    assert.equal(systemTenantBody, unknownTenantBody, "tenant system answer is byte-identical to an unknown route");
    assert.equal(systemTenantBody, JSON.stringify({ error: "not found" }));

    const systemOwner = await fetch(h.base + "/api/system", { headers: h.asOwner });
    assert.equal(systemOwner.status, 200);
    const payload = (await systemOwner.json()) as any;
    assert.equal(payload.tenant_id, OWNER_TENANT);
    assert.ok(Array.isArray(payload.providers), "providers present for operator");
    assert.equal(typeof payload.sse_clients, "number");
    assert.equal(typeof payload.started_at, "string");
    assert.equal(typeof payload.uptime_ms, "number");
    assert.equal(typeof payload.broker, "string");
    assert.equal(typeof payload.version, "string");
    assert.ok(payload.counts && typeof payload.counts === "object");
    assert.equal(payload.counts.sessions_total, 0, "operator counts cover the owner tenant only");
    assert.ok(Array.isArray(payload.dlq));
    assert.ok(payload.wakes && typeof payload.wakes.total === "number");

    // Wake-token domain unchanged: the wake credential reaches data routes
    // only as itself on wake routes, so system and account stay 401.
    for (const path of ["/api/system", "/api/account"]) {
      const wakeRes = await fetch(h.base + path, { headers: h.asWake });
      assert.equal(wakeRes.status, 401, `wake token on ${path} stays 401`);
      await wakeRes.text();
    }
    const anon = await fetch(h.base + "/api/account");
    assert.equal(anon.status, 401);
    await anon.text();

    // Route audit (ENC-804): the vault secret-name catalog is operator-global.
    const vaultTenant = await fetch(h.base + "/api/vault/secrets", { headers: h.asA });
    assert.equal(vaultTenant.status, 404);
    assert.equal(await vaultTenant.text(), systemTenantBody, "tenant vault catalog answer matches the unknown-route answer");
    const vaultOwner = await fetch(h.base + "/api/vault/secrets", { headers: h.asOwner });
    assert.equal(vaultOwner.status, 200);
    assert.deepEqual(await vaultOwner.json(), { names: ["CAC_VAULT_ALPHA"] });
    h.daemon.store.upsertEnvironment("tenant-a", "shared", "local");
    h.daemon.store.upsertEnvironment(OWNER_TENANT, "shared", "local");
    const envTenant = await fetch(h.base + "/api/environments/shared", { headers: h.asA });
    assert.equal(envTenant.status, 200);
    assert.deepEqual(((await envTenant.json()) as any).vault_secret_names, []);
    const envOwner = await fetch(h.base + "/api/environments/shared", { headers: h.asOwner });
    assert.deepEqual(((await envOwner.json()) as any).vault_secret_names, ["CAC_VAULT_ALPHA"]);

    // Regression: tenant session lists stay scoped to the acting tenant.
    const listA = await fetch(h.base + "/api/sessions", { headers: h.asA });
    assert.equal(listA.status, 200);
    assert.deepEqual(((await listA.json()) as any[]).map((s) => s.session_id), [sidA]);
    const listB = await fetch(h.base + "/api/sessions", { headers: h.asB });
    assert.deepEqual(await listB.json(), []);

    // Wrong-method GET on a known POST-only route reads as absent (404),
    // the same uniform answer as any unmatched GET under /api/ (ENC-804).
    const getNotes = await fetch(`${h.base}/api/sessions/${sidA}/notes`, { headers: h.asOwner });
    assert.equal(getNotes.status, 404, "GET on the POST-only notes route -> 404");
    assert.equal(await getNotes.text(), JSON.stringify({ error: "not found" }));
  } finally {
    await cleanup(h);
  }
});

test("account804 vault bind gate: tenant bind/unbind 404 byte-identical to unknown route, no event folded", { timeout: 60_000 }, async () => {
  const h = await makeHarness(fakeGate("entitled"));
  try {
    h.daemon.store.upsertEnvironment("tenant-a", "shared", "local");

    const unknownTenant = await fetch(h.base + "/api/definitely-not-a-route-enc804", { headers: h.asA });
    const unknownTenantBody = await unknownTenant.text();
    assert.equal(unknownTenant.status, 404);

    for (const action of ["bind", "unbind"]) {
      const res = await fetch(`${h.base}/api/environments/shared/vault-secrets/${action}`, {
        method: "POST",
        headers: { ...h.asA, "content-type": "application/json" },
        body: JSON.stringify({ secret_name: "CAC_VAULT_ALPHA" }),
      });
      const body = await res.text();
      assert.equal(res.status, 404, `tenant ${action} reads as absent`);
      assert.equal(body, unknownTenantBody, `tenant ${action} answer is byte-identical to an unknown route`);
      assert.equal(body, JSON.stringify({ error: "not found" }));
    }

    // The gate answers before the body is read: even a malformed body 404s.
    const malformed = await fetch(`${h.base}/api/environments/shared/vault-secrets/bind`, {
      method: "POST",
      headers: { ...h.asA, "content-type": "application/json" },
      body: "not json",
    });
    assert.equal(malformed.status, 404);
    assert.equal(await malformed.text(), unknownTenantBody);

    // No env.secret_bound (or unbound) event was folded for the tenant env.
    assert.deepEqual(h.daemon.store.foldEnvironmentState("tenant-a", "shared")?.vault_secrets, []);
    assert.equal(
      h.daemon.store.getEnvironmentEvents("tenant-a").filter((e) => e.type === "env.secret_bound" || e.type === "env.secret_unbound").length,
      0,
    );

    // Wake-token domain unchanged on the bind route: still 401.
    const wakeRes = await fetch(`${h.base}/api/environments/shared/vault-secrets/bind`, {
      method: "POST",
      headers: { ...h.asWake, "content-type": "application/json" },
      body: JSON.stringify({ secret_name: "CAC_VAULT_ALPHA" }),
    });
    assert.equal(wakeRes.status, 401, "wake token on the vault bind route stays 401");
    await wakeRes.text();
  } finally {
    await cleanup(h);
  }
});

test("account804 account route: tenant verdicts and operator shape", { timeout: 60_000 }, async () => {
  // Entitled tenant via stubbed client; identity stays inside its own tenant.
  const entitled = await makeHarness(fakeGate("entitled"));
  try {
    const accountA = await fetch(entitled.base + "/api/account", { headers: entitled.asA });
    assert.equal(accountA.status, 200);
    assert.deepEqual(await accountA.json(), {
      tenantId: "tenant-a",
      kind: "tenant",
      entitlement: "entitled",
      managementApiVersion: 1,
    });
    const accountB = await fetch(entitled.base + "/api/account", { headers: entitled.asB });
    const bodyB = (await accountB.json()) as any;
    assert.equal(bodyB.tenantId, "tenant-b");
    assert.equal(bodyB.kind, "tenant");

    const accountOwner = await fetch(entitled.base + "/api/account", { headers: entitled.asOwner });
    assert.equal(accountOwner.status, 200);
    assert.deepEqual(await accountOwner.json(), {
      tenantId: OWNER_TENANT,
      kind: "operator",
      entitlement: "operator",
      managementApiVersion: 1,
    });
  } finally {
    await cleanup(entitled);
  }

  // Not-entitled tenant via stubbed client.
  const denied = await makeHarness(fakeGate("not-entitled"));
  try {
    const res = await fetch(denied.base + "/api/account", { headers: denied.asA });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      tenantId: "tenant-a",
      kind: "tenant",
      entitlement: "not-entitled",
      managementApiVersion: 1,
    });
  } finally {
    await cleanup(denied);
  }

  // Unavailable: no entitlement client configured.
  const unavailable = await makeHarness(new EntitlementGate({}));
  try {
    const res = await fetch(unavailable.base + "/api/account", { headers: unavailable.asA });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      tenantId: "tenant-a",
      kind: "tenant",
      entitlement: "unavailable",
      managementApiVersion: 1,
    });
    const ownerRes = await fetch(unavailable.base + "/api/account", { headers: unavailable.asOwner });
    assert.deepEqual(await ownerRes.json(), {
      tenantId: OWNER_TENANT,
      kind: "operator",
      entitlement: "operator",
      managementApiVersion: 1,
    });
  } finally {
    await cleanup(unavailable);
  }

  // Override uid: entitled with no client configured.
  const override = await makeHarness(new EntitlementGate({ overrideUids: ["tenant-a"] }));
  try {
    const res = await fetch(override.base + "/api/account", { headers: override.asA });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      tenantId: "tenant-a",
      kind: "tenant",
      entitlement: "entitled",
      managementApiVersion: 1,
    });
  } finally {
    await cleanup(override);
  }
});
