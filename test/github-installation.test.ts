// ENC-808 per-tenant GitHub App installations: registration verifies
// the installation with GitHub and answers one uniform error for
// every failure mode; tenant pulls mint under the session tenant's
// own installation (ahead of Secret Manager / DEK checks, operator
// config repos skipped); binding and catalog key off registration;
// mint failures degrade per-secret on both paths.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { dashboardOperatorPrincipal, ownerBreakglassPrincipal, tenantPrincipal, type Principal } from "../src/principal.js";
import { GITHUB_APP_KEY_SECRET, VaultValidationError, verifyGitHubInstallation } from "../src/vault.js";
import { EventStore } from "../src/store.js";
import { cleanupTestHarness, makeTestHarness } from "./helpers/dashboard-harness.js";
import { TEST_OWNER_TENANT, makeToken, makeTokenWithClaims } from "./helpers/firebase-auth.js";
import { fakeGitHubApi, type RecordedGitHubCall } from "./helpers/github-fake.js";
import {
  encryptTenantSecret,
  InMemorySecretManager,
  makeKeypair,
  seedRunCredential,
  seedTenantEnv,
} from "./helpers/tenant-vault.js";

const SLUG = "shippopotamuslabs/stratum";
const UNIFORM = "github app installation could not be verified";
const TENANT_ONLY = "github installation registration is tenant-only";

interface TestDaemon {
  daemon: Daemon;
  dataDir: string;
  calls: RecordedGitHubCall[];
  revoked: Set<string>;
  sm: InMemorySecretManager;
}

function makeDaemon(opts: { secretManager?: InMemorySecretManager; installationId?: string } = {}): TestDaemon {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-enc808-"));
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const revoked = new Set<string>();
  const sm = opts.secretManager ?? new InMemorySecretManager();
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: { CAC_VAULT_ALPHA: "operator-alpha-value", [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "installationId" in opts ? opts.installationId : "987",
      apiUrl: "https://github.fake",
      // Includes tenant env names on purpose: non-operator tenants
      // must never resolve repositories through this map.
      environmentRepos: { "a-env": SLUG, "b-env": SLUG, "owner-env": SLUG },
      fetchFn: fakeGitHubApi(calls, { revoked }),
    },
    secretManager: sm,
    vaultDekTtlMs: 60_000,
  });
  daemon.start();
  return { daemon, dataDir, calls, revoked, sm };
}

async function cleanup(t: TestDaemon): Promise<void> {
  await t.daemon.shutdown().catch(() => undefined);
  rmSync(t.dataDir, { recursive: true, force: true });
}

function isUniform(err: unknown): boolean {
  return err instanceof VaultValidationError && err.message === UNIFORM;
}

function isTenantOnly(err: unknown): boolean {
  return err instanceof VaultValidationError && err.message === TENANT_ONLY;
}

test("verifyGitHubInstallation: verified shape, unknown and suspended throw status-only", async () => {
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const opts = { appId: "123456", privateKeyPem: privatePem, apiUrl: "https://github.fake", fetchFn: fakeGitHubApi(calls) };
  assert.deepEqual(await verifyGitHubInstallation(opts, "555"), {
    installationId: "555",
    accountLogin: "tenant-a-org",
    accountId: "777",
  });
  assert.equal(calls[0].url, "https://github.fake/app/installations/555");
  assert.equal(calls[0].method, "GET");
  await assert.rejects(() => verifyGitHubInstallation(opts, "424242"), /HTTP 404/);
  await assert.rejects(() => verifyGitHubInstallation(opts, "999"), /suspended/);
});

test("store: github_installations uniqueness, tenant keying, unregister", () => {
  const store = new EventStore(":memory:");
  try {
    const rec = { installationId: "555", accountLogin: "tenant-a-org", accountId: "777", createdAt: "2026-12-06T00:00:00.000Z" };
    assert.equal(store.registerGitHubInstallation("tenant-a", rec), true);
    assert.equal(store.registerGitHubInstallation("tenant-a", { ...rec, installationId: "666" }), false, "tenant conflict");
    assert.equal(store.registerGitHubInstallation("tenant-b", rec), false, "installation taken by another tenant");
    assert.deepEqual(store.getGitHubInstallation("tenant-a"), rec);
    assert.equal(store.getGitHubInstallation("tenant-b"), null);
    assert.equal(store.isGitHubInstallationTaken("555"), true);
    assert.equal(store.isGitHubInstallationTaken("666"), false);
    assert.equal(store.unregisterGitHubInstallation("tenant-b"), false);
    assert.equal(store.unregisterGitHubInstallation("tenant-a"), true);
    assert.equal(store.getGitHubInstallation("tenant-a"), null);
    assert.equal(store.isGitHubInstallationTaken("555"), false);
  } finally {
    store.close();
  }
});

test("register: happy path stores the verified account; every failure mode answers uniform", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const a = tenantPrincipal("tenant-a");
    const b = tenantPrincipal("tenant-b");
    const operator = ownerBreakglassPrincipal(t.daemon.tenantId);
    const operatorTenant = tenantPrincipal(t.daemon.tenantId);

    // Break-glass surfaces stay tenant-only, one plain error everywhere.
    await assert.rejects(() => t.daemon.registerGitHubInstallation(operator, "555"), isTenantOnly);
    assert.throws(() => t.daemon.getGitHubInstallationFor(operator), isTenantOnly);
    assert.throws(() => t.daemon.unregisterGitHubInstallation(operator), isTenantOnly);

    // ENC-1087: the operator tenant's own tenant principal is a tenant
    // principal like any other: read-back and unregister work (nothing
    // registered yet) instead of the tenant-only error.
    assert.deepEqual(t.daemon.getGitHubInstallationFor(operatorTenant), {
      installationId: null,
      accountLogin: null,
      accountId: null,
      registeredAt: null,
      repositories: [],
      connected: false,
    });
    assert.equal(t.daemon.unregisterGitHubInstallation(operatorTenant), false);

    // F3: the operator tenant may register its own config installation
    // (987); non-operator tenants still get the uniform error below.
    assert.equal((await t.daemon.registerGitHubInstallation(operatorTenant, "987")).installationId, "987");
    assert.equal(t.daemon.unregisterGitHubInstallation(operatorTenant), true);

    // Malformed ids are plain validation failures.
    for (const bad of ["abc", "", "12.5", 0, -3, 1.5, null, undefined]) {
      await assert.rejects(
        () => t.daemon.registerGitHubInstallation(b, bad),
        /positive integer/,
        `bad id ${String(bad)}`,
      );
    }

    // Unregistered read-back is all nulls; unregister is false.
    assert.deepEqual(t.daemon.getGitHubInstallationFor(b), {
      installationId: null,
      accountLogin: null,
      accountId: null,
      registeredAt: null,
      repositories: [],
      connected: false,
    });
    assert.equal(t.daemon.unregisterGitHubInstallation(b), false);

    // Happy path: verified account shape stored and returned.
    const registered = await t.daemon.registerGitHubInstallation(a, "555");
    assert.equal(registered.installationId, "555");
    assert.equal(registered.accountLogin, "tenant-a-org");
    assert.equal(registered.accountId, "777");
    assert.ok(Date.parse(registered.registeredAt!) > 0);
    assert.deepEqual(t.daemon.store.getGitHubInstallation("tenant-a"), {
      installationId: "555",
      accountLogin: "tenant-a-org",
      accountId: "777",
      createdAt: registered.registeredAt,
    });
    assert.ok(t.calls.some((c) => c.url === "https://github.fake/app/installations/555" && c.method === "GET"));

    // Re-registering (same tenant, any id) is the uniform error.
    await assert.rejects(() => t.daemon.registerGitHubInstallation(a, "666"), isUniform);
    await assert.rejects(() => t.daemon.registerGitHubInstallation(a, "555"), isUniform);
    assert.equal(t.daemon.store.getGitHubInstallation("tenant-a")?.installationId, "555");

    // Another tenant's id, the operator config id, a nonexistent id,
    // and a suspended installation all answer the same uniform error
    // and store nothing for B.
    for (const id of ["555", "987", "424242", "999"]) {
      await assert.rejects(() => t.daemon.registerGitHubInstallation(b, id), isUniform, `id ${id}`);
      assert.equal(t.daemon.store.getGitHubInstallation("tenant-b"), null, `no row stored for id ${id}`);
    }
    assert.equal(t.daemon.getGitHubInstallationFor(b).installationId, null);

    // Numeric input registers too.
    const regB = await t.daemon.registerGitHubInstallation(b, 666);
    assert.equal(regB.installationId, "666");
    assert.equal(regB.accountLogin, "tenant-b-org");
    assert.equal(t.daemon.unregisterGitHubInstallation(b), true);
  } finally {
    await cleanup(t);
  }
});

test("tenant pull mints under its own installation, ahead of SM and DEK; B never mints as A", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  const { daemon, sm } = t;
  const dek = randomBytes(32);
  const a = tenantPrincipal("tenant-a");
  const b = tenantPrincipal("tenant-b");
  try {
    seedTenantEnv(daemon, "tenant-a", "a-env");
    seedTenantEnv(daemon, "tenant-b", "b-env");

    // SM holds an ordinary secret and a decoy ciphertext under the
    // GitHub key name for A.
    await sm.putCiphertext("tenant-a", "CAC_VAULT_ALPHA", "CAC_VAULT_ALPHA", encryptTenantSecret(dek, "a-alpha-value", "CAC_VAULT_ALPHA"));
    await sm.putCiphertext("tenant-a", GITHUB_APP_KEY_SECRET, GITHUB_APP_KEY_SECRET, encryptTenantSecret(dek, "sm-decoy-value", GITHUB_APP_KEY_SECRET));

    // Unregistered: the GitHub name binds off the SM entry alone?
    // No — registration owns the name. The SM entry is not even
    // listed in the tenant catalog.
    await assert.rejects(
      () => daemon.setVaultBinding("a-env", GITHUB_APP_KEY_SECRET, true, a),
      /no github app installation is registered for this tenant/,
    );
    assert.deepEqual(await daemon.listVaultSecretNamesFor(a), ["CAC_VAULT_ALPHA"]);
    assert.ok(!(await daemon.listVaultSecretNamesFor(b)).includes(GITHUB_APP_KEY_SECRET));

    await daemon.registerGitHubInstallation(a, "555");
    await daemon.registerGitHubInstallation(b, "666");
    assert.deepEqual(await daemon.listVaultSecretNamesFor(a), ["CAC_VAULT_ALPHA", GITHUB_APP_KEY_SECRET]);
    assert.deepEqual(await daemon.listVaultSecretNamesFor(b), [GITHUB_APP_KEY_SECRET]);

    assert.equal((await daemon.setVaultBinding("a-env", GITHUB_APP_KEY_SECRET, true, a)).changed, true);
    assert.equal((await daemon.setVaultBinding("a-env", "CAC_VAULT_ALPHA", true, a)).changed, true);
    assert.equal((await daemon.setVaultBinding("b-env", GITHUB_APP_KEY_SECRET, true, b)).changed, true);

    const credA = await seedRunCredential(daemon, "tenant-a", "a-run", "a-env", SLUG);
    const before = t.calls.length;
    // No DEK unlocked: minting still succeeds (ahead of the DEK
    // check); the ordinary secret reports the key unavailable.
    let pull = await daemon.pullVaultSecretsByCredential(credA);
    assert.equal(pull.github_installation_token?.token, "fake-minted-token");
    assert.equal(pull.github_installation_token?.repository, SLUG);
    assert.deepEqual(pull.secrets, {});
    assert.deepEqual(pull.unavailable, [{ name: "CAC_VAULT_ALPHA", reason: "vault key unavailable" }]);
    const mintCalls = t.calls.slice(before);
    assert.ok(mintCalls.length > 0 && mintCalls.every((c) => c.url.includes("/app/installations/555/") || c.url.includes("/repos/")), "mint URLs carry only A's installation");
    assert.ok(!t.calls.some((c) => c.url.includes("/987/")), "operator installation never appears in tenant mint URLs");
    assert.ok(!sm.reads.includes(GITHUB_APP_KEY_SECRET), "SM ciphertext under the GitHub name is never read");

    // Unlocked: ordinary secret decrypts alongside the minted token.
    daemon.putVaultDek(a, dek);
    pull = await daemon.pullVaultSecretsByCredential(credA);
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: "a-alpha-value" });
    assert.equal(pull.github_installation_token?.token, "fake-minted-token");
    assert.deepEqual(pull.unavailable, []);
    assert.ok(!JSON.stringify(pull).includes("sm-decoy-value"));

    // Tenant B's credential row resolves to B: its pull mints under
    // B's own installation only, never A's.
    const credB = await seedRunCredential(daemon, "tenant-b", "b-run", "b-env", SLUG);
    const beforeB = t.calls.length;
    const pullB = await daemon.pullVaultSecretsByCredential(credB);
    assert.equal(pullB.github_installation_token?.token, "fake-minted-token");
    const bCalls = t.calls.slice(beforeB);
    assert.ok(bCalls.length > 0 && bCalls.every((c) => !c.url.includes("/555/") && !c.url.includes("/987/")), "B mint URLs carry neither A's nor the operator installation");
    assert.ok(bCalls.some((c) => c.url.includes("/app/installations/666/access_tokens")));

    // Operator environmentRepos are skipped for tenants: a
    // non-slug project in a mapped env finds no repository.
    const credA2 = await seedRunCredential(daemon, "tenant-a", "a-run-2", "a-env", "alpha");
    const beforeSkip = t.calls.length;
    const pullSkip = await daemon.pullVaultSecretsByCredential(credA2);
    assert.equal(pullSkip.github_installation_token, null);
    assert.ok(pullSkip.unavailable.some((u) => u.name === GITHUB_APP_KEY_SECRET && u.reason === "no repository is bound to this environment"));
    assert.equal(t.calls.length, beforeSkip, "no GitHub call when no tenant repository resolves");
  } finally {
    await cleanup(t);
  }
});

test("unregistered tenant pull: plain unavailable, zero GitHub calls, other secrets delivered", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  const { daemon, sm } = t;
  const dek = randomBytes(32);
  try {
    const setupId = seedTenantEnv(daemon, "tenant-c", "c-env");
    await sm.putCiphertext("tenant-c", "CAC_VAULT_ALPHA", "CAC_VAULT_ALPHA", encryptTenantSecret(dek, "c-alpha-value", "CAC_VAULT_ALPHA"));
    // Fold-level bindings for both names (the bind gate would refuse
    // the GitHub name; delivery must still fail plainly, not mint).
    for (const [seq, secret_name] of [[2, "CAC_VAULT_ALPHA"], [3, GITHUB_APP_KEY_SECRET]] as const) {
      daemon.store.appendEvent({
        tenant_id: "tenant-c",
        session_id: setupId,
        seq,
        type: "env.secret_bound",
        ts: new Date().toISOString(),
        payload: { environment: "c-env", secret_name, source: "dashboard" },
      });
    }
    daemon.putVaultDek(tenantPrincipal("tenant-c"), dek);
    const cred = await seedRunCredential(daemon, "tenant-c", "c-run", "c-env", SLUG);
    const pull = await daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: "c-alpha-value" });
    assert.equal(pull.github_installation_token, null);
    assert.deepEqual(pull.unavailable, [
      { name: GITHUB_APP_KEY_SECRET, reason: "no github app installation is registered for this tenant" },
    ]);
    assert.equal(t.calls.length, 0, "zero GitHub calls for an unregistered tenant");
  } finally {
    await cleanup(t);
  }
});

test("revoked installation: per-secret unavailable, token null, other secrets delivered (tenant and operator)", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  const { daemon, sm } = t;
  const dek = randomBytes(32);
  const a = tenantPrincipal("tenant-a");
  const operator = ownerBreakglassPrincipal(daemon.tenantId);
  try {
    seedTenantEnv(daemon, "tenant-a", "a-env");
    seedTenantEnv(daemon, "owner-tenant", "owner-env");
    await sm.putCiphertext("tenant-a", "CAC_VAULT_ALPHA", "CAC_VAULT_ALPHA", encryptTenantSecret(dek, "a-alpha-value", "CAC_VAULT_ALPHA"));
    await daemon.registerGitHubInstallation(a, "555");
    await daemon.setVaultBinding("a-env", GITHUB_APP_KEY_SECRET, true, a);
    await daemon.setVaultBinding("a-env", "CAC_VAULT_ALPHA", true, a);
    await daemon.setVaultBinding("owner-env", GITHUB_APP_KEY_SECRET, true, operator);
    await daemon.setVaultBinding("owner-env", "CAC_VAULT_ALPHA", true, operator);
    daemon.putVaultDek(a, dek);

    // Revocation lands after registration: the fake answers 404 at
    // access_tokens for both installations from here on.
    t.revoked.add("555");
    t.revoked.add("987");

    const credA = await seedRunCredential(daemon, "tenant-a", "a-run", "a-env", SLUG);
    const pullA = await daemon.pullVaultSecretsByCredential(credA);
    assert.equal(pullA.github_installation_token, null);
    assert.deepEqual(pullA.unavailable, [{ name: GITHUB_APP_KEY_SECRET, reason: "github app installation is unavailable" }]);
    assert.deepEqual(pullA.secrets, { CAC_VAULT_ALPHA: "a-alpha-value" }, "tenant pull still delivers other secrets");

    // Operator path degrades the same way (deliberate ENC-808 change
    // from the old whole-pull failure): env value delivered, token null.
    const credO = await seedRunCredential(daemon, "owner-tenant", "o-run", "owner-env", SLUG);
    const pullO = await daemon.pullVaultSecretsByCredential(credO);
    assert.equal(pullO.github_installation_token, null);
    assert.deepEqual(pullO.unavailable, [{ name: GITHUB_APP_KEY_SECRET, reason: "github app installation is unavailable" }]);
    assert.deepEqual(pullO.secrets, { CAC_VAULT_ALPHA: "operator-alpha-value" }, "operator pull still delivers other secrets");
  } finally {
    await cleanup(t);
  }
});

test("no Secret Manager and no DEK: registration alone binds, lists, mints; unregister reverses", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-enc808-nosm-"));
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi(calls),
    },
    // No secretManager, no DEK anywhere in this test.
  });
  daemon.start();
  const a = tenantPrincipal("tenant-a");
  try {
    seedTenantEnv(daemon, "tenant-a", "a-env");
    await assert.rejects(
      () => daemon.setVaultBinding("a-env", GITHUB_APP_KEY_SECRET, true, a),
      /no github app installation is registered for this tenant/,
    );
    assert.deepEqual(await daemon.listVaultSecretNamesFor(a), []);

    await daemon.registerGitHubInstallation(a, "555");
    assert.deepEqual(await daemon.listVaultSecretNamesFor(a), [GITHUB_APP_KEY_SECRET]);
    assert.equal((await daemon.setVaultBinding("a-env", GITHUB_APP_KEY_SECRET, true, a)).changed, true);

    const cred = await seedRunCredential(daemon, "tenant-a", "a-run", "a-env", SLUG);
    const pull = await daemon.pullVaultSecretsByCredential(cred);
    assert.equal(pull.github_installation_token?.token, "fake-minted-token");
    assert.deepEqual(pull.unavailable, []);

    // Unregister: catalog drops the name, read-back nulls, pull
    // reports unavailable again with no further GitHub calls.
    assert.equal(daemon.unregisterGitHubInstallation(a), true);
    assert.deepEqual(daemon.getGitHubInstallationFor(a), {
      installationId: null,
      accountLogin: null,
      accountId: null,
      registeredAt: null,
      repositories: [],
      connected: false,
    });
    assert.deepEqual(await daemon.listVaultSecretNamesFor(a), []);
    const before = calls.length;
    const pull2 = await daemon.pullVaultSecretsByCredential(cred);
    assert.equal(pull2.github_installation_token, null);
    assert.deepEqual(pull2.unavailable, [
      { name: GITHUB_APP_KEY_SECRET, reason: "no github app installation is registered for this tenant" },
    ]);
    assert.equal(calls.length, before);
    assert.equal(daemon.unregisterGitHubInstallation(a), false);
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("account HTTP: register/read/unregister shapes, tenant scoping, operator plain errors", { timeout: 120_000 }, async () => {
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const sm = new InMemorySecretManager();
  const h = await makeTestHarness({
    dataDirPrefix: "cac-enc808-http-",
    secretManager: sm,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi(calls),
    },
  });
  try {
    const jsonA = { ...h.asA, "content-type": "application/json" };
    const jsonB = { ...h.asB, "content-type": "application/json" };
    const nullShape = { installationId: null, accountLogin: null, accountId: null, registeredAt: null, repositories: [], connected: false };

    let res = await fetch(h.base + "/api/account/github-installation", { headers: h.asA });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), nullShape);

    // Unregister with nothing registered is the documented 404.
    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: h.asA });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "no github app installation is registered" });

    // Malformed id is a plain 400 before any GitHub call.
    const beforeBad = calls.length;
    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ installationId: "abc" }),
    });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /positive integer/);
    assert.equal(calls.length, beforeBad);

    // Register as A: 201 with the verified account shape.
    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ installationId: "555" }),
    });
    assert.equal(res.status, 201);
    const registered = (await res.json()) as Record<string, unknown>;
    assert.equal(registered.installationId, "555");
    assert.equal(registered.accountLogin, "tenant-a-org");
    assert.equal(registered.accountId, "777");
    assert.equal(typeof registered.registeredAt, "string");

    res = await fetch(h.base + "/api/account/github-installation", { headers: h.asA });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), registered);

    // B sees nulls, cannot take A's installation (uniform 400).
    res = await fetch(h.base + "/api/account/github-installation", { headers: h.asB });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), nullShape);
    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: jsonB,
      body: JSON.stringify({ installationId: "555" }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: UNIFORM });

    // Operator (break-glass) gets the plain tenant-only validation error.
    for (const [method, path, headers, body] of [
      ["GET", "/api/account/github-installation", h.asOwner, undefined],
      ["POST", "/api/account/github-installation", { ...h.asOwner, "content-type": "application/json" }, JSON.stringify({ installationId: "666" })],
      ["POST", "/api/account/github-installation/unregister", h.asOwner, undefined],
    ] as const) {
      res = await fetch(h.base + path, { method, headers, body });
      assert.equal(res.status, 400, `${method} ${path} as operator`);
      assert.deepEqual(await res.json(), { error: TENANT_ONLY });
    }

    // Unregister as A: 200, then read-back nulls and a second 404.
    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: h.asA });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    res = await fetch(h.base + "/api/account/github-installation", { headers: h.asA });
    assert.deepEqual(await res.json(), nullShape);
    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: h.asA });
    assert.equal(res.status, 404);
    await res.text();
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("account HTTP: operator-tenant tenant principal loads card, registers, unregisters (ENC-1087)", { timeout: 120_000 }, async () => {
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const sm = new InMemorySecretManager();
  const h = await makeTestHarness({
    dataDirPrefix: "cac-enc1087-http-",
    secretManager: sm,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi(calls),
    },
  });
  try {
    // Tenant-kind principal for the daemon (operator) tenant itself:
    // a Firebase token whose sub is the operator tenant, no admin claim.
    assert.equal(h.daemon.tenantId, TEST_OWNER_TENANT);
    const asOperatorTenant = { authorization: `Bearer ${makeToken(TEST_OWNER_TENANT)}` };
    const nullShape = { installationId: null, accountLogin: null, accountId: null, registeredAt: null, repositories: [], connected: false };

    // (1) GET summary load answers the all-nulls shape, not tenant-only.
    let res = await fetch(h.base + "/api/account/github-installation", { headers: asOperatorTenant });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), nullShape);

    // (3) POST register verifies against the fake GitHub API and stores.
    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: { ...asOperatorTenant, "content-type": "application/json" },
      body: JSON.stringify({ installationId: "666" }),
    });
    assert.equal(res.status, 201);
    const registered = (await res.json()) as Record<string, unknown>;
    assert.equal(registered.installationId, "666");
    assert.equal(registered.accountLogin, "tenant-b-org");
    assert.equal(registered.accountId, "888");
    assert.equal(h.daemon.store.getGitHubInstallation(TEST_OWNER_TENANT)?.installationId, "666");

    res = await fetch(h.base + "/api/account/github-installation", { headers: asOperatorTenant });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), registered);

    // (4) POST unregister removes the row; a second one is the documented 404.
    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: asOperatorTenant });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(h.daemon.store.getGitHubInstallation(TEST_OWNER_TENANT), null);

    res = await fetch(h.base + "/api/account/github-installation", { headers: asOperatorTenant });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), nullShape);

    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: asOperatorTenant });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "no github app installation is registered" });
  } finally {
    await cleanupTestHarness(h);
  }
});

void test("minting: operator tenant mints under its registered installation, not the config id (F1)", { timeout: 120_000 }, async () => {
  for (const installationId of ["987", undefined] as const) {
    const t = makeDaemon({ installationId });
    try {
      const opTenant = tenantPrincipal(t.daemon.tenantId);
      seedTenantEnv(t.daemon, "owner-tenant", "owner-env");
      await t.daemon.registerGitHubInstallation(opTenant, "555");
      await t.daemon.setVaultBinding("owner-env", GITHUB_APP_KEY_SECRET, true, opTenant);
      const cred = await seedRunCredential(t.daemon, "owner-tenant", "o-run", "owner-env", SLUG);
      const before = t.calls.length;
      const pull = await t.daemon.pullVaultSecretsByCredential(cred);
      assert.equal(pull.github_installation_token?.token, "fake-minted-token", `config=${String(installationId)}`);
      const mint = t.calls.slice(before);
      assert.ok(mint.some((c) => c.url.includes("/app/installations/555/access_tokens")), `registered id mints: ${mint.map((c) => c.url).join(",")}`);
      assert.ok(!mint.some((c) => c.url.includes("/987/")), "config installation never mints when a registration exists");
    } finally {
      await cleanup(t);
    }
  }
});

void test("vault gate: tenant-kind operator principal needs registration for the app-key name (F2)", { timeout: 120_000 }, async () => {
  const t = makeDaemon();
  try {
    const { daemon } = t;
    const opTenant = tenantPrincipal(daemon.tenantId);
    const catalog = async (p: Principal) => daemon.listVaultSecretNamesFor(p);
    const syncNames = () => daemon.getEnvironmentState("owner-env", opTenant)?.vault_secret_names ?? [];
    seedTenantEnv(daemon, "owner-tenant", "owner-env");
    // Before registration: absent/fails for tenant-kind on the operator
    // tenant, while break-glass and dashboard-operator keep the env catalog.
    assert.deepEqual(await catalog(opTenant), ["CAC_VAULT_ALPHA"]);
    assert.ok(!syncNames().includes(GITHUB_APP_KEY_SECRET));
    await assert.rejects(() => daemon.setVaultBinding("owner-env", GITHUB_APP_KEY_SECRET, true, opTenant), /no github app installation is registered for this tenant/);
    assert.ok((await catalog(ownerBreakglassPrincipal(daemon.tenantId))).includes(GITHUB_APP_KEY_SECRET));
    assert.ok((await catalog(dashboardOperatorPrincipal(daemon.tenantId))).includes(GITHUB_APP_KEY_SECRET));
    // After registration: present/binds.
    await daemon.registerGitHubInstallation(opTenant, "555");
    assert.deepEqual(await catalog(opTenant), ["CAC_VAULT_ALPHA", GITHUB_APP_KEY_SECRET]);
    assert.ok(syncNames().includes(GITHUB_APP_KEY_SECRET));
    assert.equal((await daemon.setVaultBinding("owner-env", GITHUB_APP_KEY_SECRET, true, opTenant)).changed, true);
    // After unregister: absent/fails again.
    assert.equal(daemon.unregisterGitHubInstallation(opTenant), true);
    assert.deepEqual(await catalog(opTenant), ["CAC_VAULT_ALPHA"]);
    assert.ok(!syncNames().includes(GITHUB_APP_KEY_SECRET));
    await assert.rejects(() => daemon.setVaultBinding("owner-env", GITHUB_APP_KEY_SECRET, true, opTenant), /no github app installation is registered for this tenant/);
  } finally {
    await cleanup(t);
  }
});

void test("account HTTP: Firebase dashboard operator principal loads card, registers, unregisters; break-glass stays rejected (ENC-1127)", { timeout: 120_000 }, async () => {
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const sm = new InMemorySecretManager();
  const h = await makeTestHarness({
    dataDirPrefix: "cac-enc1127-http-",
    secretManager: sm,
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi(calls),
    },
  });
  try {
    const nullShape = { installationId: null, accountLogin: null, accountId: null, registeredAt: null, repositories: [], connected: false };
    const adminUid = "admin-uid-1127";
    const asAdmin = { authorization: `Bearer ${makeTokenWithClaims({ admin: true }, { sub: adminUid })}` };
    const asOwnerAdmin = { authorization: `Bearer ${makeTokenWithClaims({ admin: true }, { sub: TEST_OWNER_TENANT })}` };

    // Non-owner admin-claim operator loads card, registers, reads tracked repos, and unregisters.
    let res = await fetch(h.base + "/api/account/github-installation", { headers: asAdmin });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), nullShape);

    // Non-owner operator cannot take the daemon's config installation (987): uniform 400.
    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: { ...asAdmin, "content-type": "application/json" },
      body: JSON.stringify({ installationId: "987" }),
    });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: UNIFORM });

    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: { ...asAdmin, "content-type": "application/json" },
      body: JSON.stringify({ installationId: "555" }),
    });
    assert.equal(res.status, 201);
    const registered = (await res.json()) as Record<string, unknown>;
    assert.equal(registered.installationId, "555");
    assert.equal(registered.connected, true);
    assert.equal(h.daemon.store.getGitHubInstallation(adminUid)?.installationId, "555");

    // Tracked repositories surface on the summary for the operator account.
    h.daemon.store.addGitHubInstallationRepositories(adminUid, ["shippopotamuslabs/enclave"]);
    res = await fetch(h.base + "/api/account/github-installation", { headers: asAdmin });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { repositories: string[] }).repositories, ["shippopotamuslabs/enclave"]);

    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: asAdmin });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(h.daemon.store.getGitHubInstallation(adminUid), null);

    // Owner-tenant admin-claim operator may register its own config installation (987).
    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: { ...asOwnerAdmin, "content-type": "application/json" },
      body: JSON.stringify({ installationId: "987" }),
    });
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as { installationId: string }).installationId, "987");
    res = await fetch(h.base + "/api/account/github-installation/unregister", { method: "POST", headers: asOwnerAdmin });
    assert.equal(res.status, 200);
    await res.text();

    // Break-glass stays rejected on every route with the plain tenant-only error.
    for (const [method, path, body] of [
      ["GET", "/api/account/github-installation", undefined],
      ["POST", "/api/account/github-installation", JSON.stringify({ installationId: "666" })],
      ["POST", "/api/account/github-installation/unregister", undefined],
    ] as const) {
      res = await fetch(h.base + path, {
        method,
        headers: body ? { ...h.asOwner, "content-type": "application/json" } : h.asOwner,
        body,
      });
      assert.equal(res.status, 400, `${method} ${path} as break-glass`);
      assert.deepEqual(await res.json(), { error: TENANT_ONLY });
    }
  } finally {
    await cleanupTestHarness(h);
  }
});

