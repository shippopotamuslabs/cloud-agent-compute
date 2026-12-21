// ENC-807 tenant vault: GCP Secret Manager ciphertext storage,
// client-side zero-knowledge encryption (Enclave format), in-memory
// DEK unlock, and the three reshaped ENC-804 gates. All GCP traffic
// runs through an injected fake fetchFn. Plaintext values and DEKs
// must never appear in events or the store file.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, randomBytes } from "node:crypto";
import { readFileSync, rmSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal, tenantPrincipal } from "../src/principal.js";
import { SECRET_MANAGER_URLS, SecretManagerClient, isLabelSafeAlias, labelValue, tenantSecretId } from "../src/secret-manager.js";
import { formatRedactedConfig, loadConfig } from "../src/config.js";
import { GITHUB_APP_KEY_SECRET, VaultValidationError, decryptTenantSecret, vaultSecretAad } from "../src/vault.js";
import { cleanupTestHarness, makeTestHarness } from "./helpers/dashboard-harness.js";
import { makeTokenWithClaims } from "./helpers/firebase-auth.js";
import { encryptTenantSecret, makeKeypair, seedRunCredential, seedTenantEnv } from "./helpers/tenant-vault.js";

const PROJECT = "test-project";
const SA_EMAIL = "cac-sa@test-project.iam.gserviceaccount.com";

interface SmCall {
  url: string;
  method: string;
  authorization: string | null;
  body: string | null;
}

interface FakeSecret {
  labels: Record<string, string>;
  versions: Buffer[];
}

/** Fake Secret Manager + token endpoint over injected fetchFn. Records every call. */
class FakeSecretManager {
  secrets = new Map<string, FakeSecret>();
  calls: SmCall[] = [];
  tokenCalls = 0;
  createCalls = 0;
  now = Date.now();
  failReads = false;
  failLabelPatch = false;

  fetchFn = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? init.body : null;
    this.calls.push({ url: u, method, authorization: headers.authorization ?? null, body });

    if (u === SECRET_MANAGER_URLS.token) {
      this.tokenCalls += 1;
      return Response.json({ access_token: `fake-access-${this.tokenCalls}`, expires_in: 3600 });
    }
    if (!headers.authorization?.startsWith("Bearer fake-access-")) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const parsed = new URL(u);
    const path = decodedPath(parsed.pathname);
    const parts = path.split("/").filter(Boolean); // v1, projects, P, secrets, ...
    const idx = parts.indexOf("secrets");
    const rest = parts.slice(idx + 1);

    // GET /projects/P/secrets (list, capped at 2 per page)
    if (method === "GET" && rest.length === 0) {
      const pageSize = 2;
      const offset = Number.parseInt(parsed.searchParams.get("pageToken") ?? "0", 10) || 0;
      const ids = [...this.secrets.keys()].sort();
      const page = ids.slice(offset, offset + pageSize);
      const next = offset + pageSize < ids.length ? String(offset + pageSize) : undefined;
      return Response.json({
        secrets: page.map((id) => ({ name: `projects/${PROJECT}/secrets/${id}`, labels: this.secrets.get(id)!.labels })),
        ...(next ? { nextPageToken: next } : {}),
      });
    }
    // POST /projects/P/secrets?secretId=...
    if (method === "POST" && rest.length === 0) {
      this.createCalls += 1;
      const id = parsed.searchParams.get("secretId") ?? "";
      if (this.secrets.has(id)) return Response.json({ error: "exists" }, { status: 409 });
      const labels = (JSON.parse(body ?? "{}") as { labels?: Record<string, string> }).labels ?? {};
      this.secrets.set(id, { labels, versions: [] });
      return Response.json({ name: `projects/${PROJECT}/secrets/${id}`, labels });
    }
    const id = rest[0] ?? "";
    // POST /secrets/{id}:addVersion
    if (method === "POST" && id.endsWith(":addVersion")) {
      const secretId = id.slice(0, -":addVersion".length);
      const secret = this.secrets.get(secretId);
      if (!secret) return Response.json({ error: "not found" }, { status: 404 });
      const data = (JSON.parse(body ?? "{}") as { payload?: { data?: string } }).payload?.data ?? "";
      secret.versions.push(Buffer.from(data, "base64"));
      return Response.json({});
    }
    // GET /secrets/{id}/versions/latest:access
    if (method === "GET" && rest[1] === "versions") {
      if (this.failReads) return Response.json({ error: "boom" }, { status: 500 });
      const secret = this.secrets.get(id);
      if (!secret || secret.versions.length === 0) return Response.json({ error: "not found" }, { status: 404 });
      const data = secret.versions[secret.versions.length - 1].toString("base64");
      return Response.json({ payload: { data } });
    }
    // PATCH /secrets/{id}?updateMask=labels
    if (method === "PATCH" && rest.length === 1) {
      if (parsed.searchParams.get("updateMask") !== "labels") return Response.json({ error: "bad mask" }, { status: 400 });
      if (this.failLabelPatch) return Response.json({ error: "boom" }, { status: 500 });
      const secret = this.secrets.get(id);
      if (!secret) return Response.json({ error: "not found" }, { status: 404 });
      const labels = (JSON.parse(body ?? "{}") as { labels?: Record<string, string> }).labels ?? {};
      secret.labels = { ...labels };
      return Response.json({ name: `projects/${PROJECT}/secrets/${id}`, labels: secret.labels });
    }
    // GET /secrets/{id}
    if (method === "GET" && rest.length === 1) {
      const secret = this.secrets.get(id);
      if (!secret) return Response.json({ error: "not found" }, { status: 404 });
      return Response.json({ name: `projects/${PROJECT}/secrets/${id}`, labels: secret.labels });
    }
    return Response.json({ error: "unexpected" }, { status: 404 });
  };

  private kp: { privatePem: string; publicPem: string } | null = null;
  keypair() {
    if (!this.kp) this.kp = makeKeypair();
    return this.kp;
  }

  client(publicOpts?: { now?: () => number }): SecretManagerClient {
    return new SecretManagerClient({
      projectId: PROJECT,
      clientEmail: SA_EMAIL,
      privateKeyPem: this.keypair().privatePem,
      fetchFn: this.fetchFn as unknown as typeof fetch,
      now: publicOpts?.now,
    });
  }

  seed(id: string, labels: Record<string, string>, bytes: Buffer) {
    this.secrets.set(id, { labels, versions: [bytes] });
  }
}

test("secret manager: SA JWT shape (iss/scope/aud, RS256) verified against the SA public key", async () => {
  const fake = new FakeSecretManager();
  const client = fake.client();
  await client.listTenantSecretNames("tenant-a");
  const tokenCall = fake.calls.find((c) => c.url === SECRET_MANAGER_URLS.token);
  assert.ok(tokenCall, "token exchange happened");
  assert.equal(tokenCall.method, "POST");
  const form = new URLSearchParams(tokenCall.body ?? "");
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const jwt = form.get("assertion") ?? "";
  const [h, p, sig] = jwt.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  assert.equal(header.alg, "RS256");
  assert.equal(payload.iss, SA_EMAIL);
  assert.equal(payload.scope, "https://www.googleapis.com/auth/cloud-platform");
  assert.equal(payload.aud, SECRET_MANAGER_URLS.token);
  assert.ok(payload.exp - payload.iat === 3600);
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(fake.keypair().publicPem, Buffer.from(sig, "base64url"));
  assert.equal(ok, true, "SA JWT signature verifies");
});

test("secret manager: access token caches single-flight and expires with margin", async () => {
  const fake = new FakeSecretManager();
  let now = 1_700_000_000_000;
  const client = fake.client({ now: () => now });
  // Concurrent calls share one exchange.
  await Promise.all([
    client.listTenantSecretNames("tenant-a"),
    client.listTenantSecretNames("tenant-a"),
    client.exists("tenant-a", "CAC_VAULT_ALPHA"),
  ]);
  assert.equal(fake.tokenCalls, 1);
  // Still cached well inside the window.
  now += 3_000_000;
  await client.listTenantSecretNames("tenant-a");
  assert.equal(fake.tokenCalls, 1);
  // Past expires_in minus the 60s margin: a fresh exchange happens.
  now += 1_000_000;
  await client.listTenantSecretNames("tenant-a");
  assert.equal(fake.tokenCalls, 2);
});

test("secret manager: list paginates and filters by tenant prefix; put stores bytes verbatim", async () => {
  const fake = new FakeSecretManager();
  const raw = Buffer.from("opaque-ciphertext-bytes-0123456789", "utf8");
  fake.seed(tenantSecretId("tenant-a", "CAC_VAULT_BETA"), {}, raw);
  fake.seed(tenantSecretId("tenant-a", "CAC_VAULT_ALPHA"), { alias: "my-alias" }, raw);
  fake.seed(tenantSecretId("tenant-b", "CAC_VAULT_ALPHA"), {}, raw);
  fake.seed("cac-tenant-a-notvault", {}, raw);
  fake.seed("unrelated-secret", {}, raw);
  const client = fake.client();

  assert.deepEqual(await client.listTenantSecretNames("tenant-a"), ["CAC_VAULT_ALPHA", "CAC_VAULT_BETA"]);
  assert.deepEqual(await client.listTenantSecretNames("tenant-b"), ["CAC_VAULT_ALPHA"]);
  assert.equal(await client.exists("tenant-a", "CAC_VAULT_ALPHA"), true);
  assert.equal(await client.exists("tenant-a", "CAC_VAULT_MISSING"), false);

  const stored = await client.getCiphertext("tenant-a", "CAC_VAULT_ALPHA");
  assert.ok(stored);
  assert.equal(stored.bytes.equals(raw), true);
  assert.equal(stored.alias, "my-alias");
  assert.equal(await client.getCiphertext("tenant-a", "CAC_VAULT_MISSING"), null);

  // putCiphertext: create once with labels + automatic replication, then addVersion.
  const bytes = randomBytes(40);
  await client.putCiphertext("tenant-a", "CAC_VAULT_GAMMA", "gamma-alias", bytes);
  await client.putCiphertext("tenant-a", "CAC_VAULT_GAMMA", "gamma-alias", bytes);
  assert.equal(fake.createCalls, 1, "second put reuses the secret");
  const secret = fake.secrets.get(tenantSecretId("tenant-a", "CAC_VAULT_GAMMA"));
  assert.ok(secret);
  assert.deepEqual(secret.versions, [bytes, bytes]);
  assert.equal(secret.labels.managed_by, "cac");
  assert.equal(secret.labels.alias, "gamma-alias");
  const createCall = fake.calls.find((c) => c.method === "POST" && c.url.includes("secretId="));
  assert.ok(createCall, "create request recorded");
  const createBody = JSON.parse(createCall.body!) as {
    labels?: Record<string, string>;
    replication?: unknown;
  };
  assert.deepEqual(createBody.replication, { automatic: {} });
  assert.equal(createBody.labels?.managed_by, "cac");
  assert.equal(createBody.labels?.alias, "gamma-alias");
  assert.equal(createBody.labels?.tenant_id, "tenant-a");
  assert.equal(createBody.labels?.vault_name, "cac_vault_gamma");
  const addCall = fake.calls.filter((c) => c.url.includes(":addVersion")).at(-1);
  assert.deepEqual(Buffer.from((JSON.parse(addCall!.body!) as { payload: { data: string } }).payload.data, "base64"), bytes);

  // Defensive segment validation before any request.
  const before = fake.calls.length;
  await assert.rejects(() => client.exists("bad uid!", "CAC_VAULT_ALPHA"));
  await assert.rejects(() => client.exists("tenant-a", "SPRITES_TOKEN"));
  assert.equal(fake.calls.length, before);
  assert.equal(tenantSecretId("tenant-a", "CAC_VAULT_ALPHA"), "cac-tenant-a-CAC_VAULT_ALPHA");
});

test("decryptTenantSecret interop: AAD form, legacy null-AAD fallback, wrong key/alias fail", () => {
  assert.equal(vaultSecretAad("my-alias").toString("utf8"), "ApiKeyManager|api_key_value|my-alias");
  const dek = randomBytes(32);
  const aadBytes = encryptTenantSecret(dek, "tenant-secret-value", "my-alias");
  assert.equal(decryptTenantSecret(dek, aadBytes, "my-alias"), "tenant-secret-value");

  const legacyBytes = encryptTenantSecret(dek, "legacy-value", "ignored-alias", true);
  assert.equal(decryptTenantSecret(dek, legacyBytes, "anything"), "legacy-value");

  assert.throws(() => decryptTenantSecret(randomBytes(32), aadBytes, "my-alias"), /could not be decrypted/);
  assert.throws(() => decryptTenantSecret(dek, aadBytes, "wrong-alias"), /could not be decrypted/);
  assert.throws(() => decryptTenantSecret(dek, Buffer.alloc(10), "my-alias"), /could not be decrypted/);
  assert.throws(() => decryptTenantSecret(Buffer.alloc(16), aadBytes, "my-alias"), /could not be decrypted/);
});

test("secret manager: isLabelSafeAlias accepts only lossless label round-trips", () => {
  assert.equal(isLabelSafeAlias("my_alias-1"), true);
  assert.equal(isLabelSafeAlias("a".repeat(63)), true);
  assert.equal(isLabelSafeAlias("MyAlias"), false);
  assert.equal(isLabelSafeAlias("my.alias"), false);
  assert.equal(isLabelSafeAlias("a".repeat(64)), false);
  assert.equal(isLabelSafeAlias(""), false);
  assert.equal(isLabelSafeAlias(undefined), false);
  assert.equal(labelValue("my_alias-1"), "my_alias-1");
  assert.equal(labelValue("MyAlias"), "myalias");
});

test("daemon tenant flow: label-unsafe explicit aliases rejected, re-upload refreshes the alias label", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-tenant-vault-alias-"));
  const fake = new FakeSecretManager();
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: {},
    secretManager: fake.client(),
    vaultDekTtlMs: 60_000,
  });
  daemon.start();
  const dek = randomBytes(32);
  const tenantA = tenantPrincipal("tenant-a");
  try {
    seedTenantEnv(daemon, "tenant-a", "alias-env");

    // Label-unsafe explicit aliases reject at the daemon and store nothing.
    const ct1 = encryptTenantSecret(dek, "first-value", "first_alias");
    for (const bad of ["MyAlias", "my.alias", "a".repeat(64)]) {
      await assert.rejects(
        () => daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", bad, ct1),
        (err: unknown) => {
          assert.ok(err instanceof VaultValidationError);
          assert.equal(
            (err).message,
            "vault secret alias must use lowercase letters, digits, '-' or '_' (max 63 characters)",
          );
          return true;
        },
      );
    }
    assert.equal(fake.secrets.size, 0, "nothing stored for rejected aliases");

    // Label-safe explicit alias round-trips end-to-end.
    await daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", "first_alias", ct1);
    await daemon.setVaultBinding("alias-env", "CAC_VAULT_ALPHA", true, tenantA);
    daemon.putVaultDek(tenantA, dek);
    const cred = await seedRunCredential(daemon, "tenant-a", "alias-run", "alias-env");
    let pull = await daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: "first-value" });
    assert.equal(fake.calls.filter((c) => c.method === "PATCH").length, 0, "create path sets labels, no PATCH");

    // Re-upload under a different label-safe alias: addVersion, then a
    // labels PATCH carries the new alias so pull decrypts the new bytes.
    const ct2 = encryptTenantSecret(dek, "second-value", "second_alias");
    await daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", "second_alias", ct2);
    const patchCalls = fake.calls.filter((c) => c.method === "PATCH");
    assert.equal(patchCalls.length, 1);
    assert.equal(patchCalls[0].method, "PATCH");
    assert.ok(patchCalls[0].url.includes("?updateMask=labels"), "PATCH targets updateMask=labels");
    assert.ok(patchCalls[0].url.includes(tenantSecretId("tenant-a", "CAC_VAULT_ALPHA")));
    const patchBody = JSON.parse(patchCalls[0].body!) as { labels?: Record<string, string> };
    assert.deepEqual(patchBody.labels, {
      tenant_id: "tenant-a",
      vault_name: "cac_vault_alpha",
      alias: "second_alias",
      managed_by: "cac",
    });
    const lastAddIdx = fake.calls.map((c) => c.url).lastIndexOf(fake.calls.filter((c) => c.url.includes(":addVersion")).at(-1)!.url);
    assert.ok(fake.calls.indexOf(patchCalls[0]) > lastAddIdx, "labels PATCH follows addVersion");
    const stored = await fake.client().getCiphertext("tenant-a", "CAC_VAULT_ALPHA");
    assert.ok(stored);
    assert.equal(stored.alias, "second_alias");
    assert.equal(stored.bytes.equals(ct2), true, "ciphertext bytes stored verbatim");

    pull = await daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: "second-value" });

    // A failed labels PATCH fails the put (status-only error).
    fake.failLabelPatch = true;
    await assert.rejects(
      () => daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", "third_alias", ct2),
      /secret store label update failed: HTTP 500/,
    );
    fake.failLabelPatch = false;

    // Omitted alias defaults to the vault name and still decrypts.
    const ctDefault = encryptTenantSecret(dek, "default-value", "CAC_VAULT_BETA");
    await daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_BETA", undefined, ctDefault);
    await daemon.setVaultBinding("alias-env", "CAC_VAULT_BETA", true, tenantA);
    pull = await daemon.pullVaultSecretsByCredential(cred);
    assert.equal(pull.secrets.CAC_VAULT_BETA, "default-value");
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

function decodedPath(pathname: string): string {
  return pathname
    .split("/")
    .map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    })
    .join("/");
}

test("daemon tenant flow: upload, catalog, bind, unlock, pull; cross-tenant and operator isolation", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-tenant-vault-"));
  const fake = new FakeSecretManager();
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: { CAC_VAULT_ALPHA: "operator-alpha-value", CAC_VAULT_SHARED: "operator-shared-value" },
    secretManager: fake.client(),
    vaultDekTtlMs: 60_000,
  });
  daemon.start();
  const dekA = randomBytes(32);
  const dekB = randomBytes(32);
  const plaintext = "tenant-a-secret-value";
  const ciphertext = encryptTenantSecret(dekA, plaintext, "alpha-alias");
  try {
    const tenantA = tenantPrincipal("tenant-a");
    const tenantB = tenantPrincipal("tenant-b");
    const operator = ownerBreakglassPrincipal(daemon.tenantId);
    seedTenantEnv(daemon, "tenant-a", "a-env");
    seedTenantEnv(daemon, "tenant-b", "b-env");

    // Upload validation: operator rejected, bad name, oversize.
    await assert.rejects(() => daemon.putTenantSecretCiphertext(operator, "CAC_VAULT_ALPHA", undefined, ciphertext), VaultValidationError);
    await assert.rejects(() => daemon.putTenantSecretCiphertext(tenantA, "SPRITES_TOKEN", undefined, ciphertext), VaultValidationError);
    await assert.rejects(
      () => daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", undefined, Buffer.alloc(16_385)),
      VaultValidationError,
    );

    // Bind before upload fails validation; after upload it works.
    await assert.rejects(
      () => daemon.setVaultBinding("a-env", "CAC_VAULT_ALPHA", true, tenantA),
      /not set for this tenant; upload it first/,
    );
    await daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", "alpha-alias", ciphertext);
    assert.deepEqual(await daemon.listVaultSecretNamesFor(tenantA), ["CAC_VAULT_ALPHA"]);
    assert.deepEqual(await daemon.listVaultSecretNamesFor(operator), ["CAC_VAULT_ALPHA", "CAC_VAULT_SHARED"]);
    assert.deepEqual(await daemon.listVaultSecretNamesFor(tenantB), []);
    assert.equal((await daemon.setVaultBinding("a-env", "CAC_VAULT_ALPHA", true, tenantA)).changed, true);

    // Tenant B cannot bind a name that exists only under A, and binding
    // to another tenant's env is unknown-environment.
    await assert.rejects(() => daemon.setVaultBinding("b-env", "CAC_VAULT_ALPHA", true, tenantB), /not set for this tenant/);
    await assert.rejects(() => daemon.setVaultBinding("a-env", "CAC_VAULT_ALPHA", true, tenantB), /unknown environment/);

    // Seed a B binding for the same name directly (fold-level): B pull
    // looks under B's own id and misses, never receiving A's value or
    // the coinciding operator env value.
    daemon.store.appendEvent({
      tenant_id: "tenant-b",
      session_id: "b-env-setup",
      seq: 2,
      type: "env.secret_bound",
      ts: new Date().toISOString(),
      payload: { environment: "b-env", secret_name: "CAC_VAULT_ALPHA", source: "dashboard" },
    });

    const credA = await seedRunCredential(daemon, "tenant-a", "a-run", "a-env");
    const credB = await seedRunCredential(daemon, "tenant-b", "b-run", "b-env");

    // No unlock yet: vault key unavailable.
    let pull = await daemon.pullVaultSecretsByCredential(credA);
    assert.deepEqual(pull.secrets, {});
    assert.deepEqual(pull.unavailable, [{ name: "CAC_VAULT_ALPHA", reason: "vault key unavailable" }]);

    // Unlock validation and copy semantics.
    assert.throws(() => daemon.putVaultDek(tenantA, Buffer.alloc(16)), VaultValidationError);
    assert.throws(() => daemon.putVaultDek(operator, dekA), VaultValidationError);
    const callerCopy = Buffer.from(dekA);
    daemon.putVaultDek(tenantA, callerCopy);
    callerCopy.fill(0); // mutating the caller buffer must not affect the stored copy

    pull = await daemon.pullVaultSecretsByCredential(credA);
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: plaintext });
    assert.ok(!JSON.stringify(pull).includes("operator-alpha-value"), "never the operator env value for a coinciding name");

    // Wrong DEK cannot decrypt.
    daemon.putVaultDek(tenantA, randomBytes(32));
    pull = await daemon.pullVaultSecretsByCredential(credA);
    assert.deepEqual(pull.unavailable, [{ name: "CAC_VAULT_ALPHA", reason: "secret could not be decrypted" }]);

    // B with its own DEK unlocked still misses under B's secret id.
    daemon.putVaultDek(tenantB, dekB);
    const pullB = await daemon.pullVaultSecretsByCredential(credB);
    assert.deepEqual(pullB.secrets, {});
    assert.deepEqual(pullB.unavailable, [{ name: "CAC_VAULT_ALPHA", reason: "vault secret not found" }]);

    // GitHub app key for a tenant (ENC-808 deliberately changes the
    // ENC-807 expectation): a Secret Manager entry under the name is
    // ignored. Binding requires a registered installation (A has
    // none on this daemon), and even a fold-level binding never
    // decrypts or delivers the SM ciphertext; with no app config on
    // this daemon the mint reports not-configured, token stays null.
    const ghCipher = encryptTenantSecret(dekA, "fake-app-key", GITHUB_APP_KEY_SECRET);
    await daemon.putTenantSecretCiphertext(tenantA, GITHUB_APP_KEY_SECRET, undefined, ghCipher);
    await assert.rejects(
      () => daemon.setVaultBinding("a-env", GITHUB_APP_KEY_SECRET, true, tenantA),
      /no github app installation is registered for this tenant/,
    );
    daemon.store.appendEvent({
      tenant_id: "tenant-a",
      session_id: "a-env-setup",
      seq: 3,
      type: "env.secret_bound",
      ts: new Date().toISOString(),
      payload: { environment: "a-env", secret_name: GITHUB_APP_KEY_SECRET, source: "dashboard" },
    });
    daemon.putVaultDek(tenantA, dekA);
    pull = await daemon.pullVaultSecretsByCredential(credA);
    assert.equal(pull.github_installation_token, null);
    assert.deepEqual(pull.unavailable, [
      { name: GITHUB_APP_KEY_SECRET, reason: "github app minting is not configured on the daemon" },
    ]);
    assert.equal(pull.secrets.CAC_VAULT_ALPHA, plaintext);
    assert.ok(!JSON.stringify(pull).includes("fake-app-key"), "SM ciphertext under the GitHub name is never delivered");

    // Curated-env tenant session folds no bindings under A: pull {}.
    const credCurated = await seedRunCredential(daemon, "tenant-a", "a-curated-run", "python-documents-data");
    const curatedPull = await daemon.pullVaultSecretsByCredential(credCurated);
    assert.deepEqual(curatedPull.secrets, {});
    assert.deepEqual(curatedPull.unavailable, []);

    // Secret store failure reads plainly.
    fake.failReads = true;
    const failPull = await daemon.pullVaultSecretsByCredential(credA);
    assert.ok(failPull.unavailable.some((u) => u.reason === "secret store unavailable"));
    fake.failReads = false;

    // No plaintext, DEK (b64/hex), or ciphertext b64 in any event or the store file.
    const allEvents = JSON.stringify([
      ...daemon.store.getEnvironmentEvents("tenant-a"),
      ...daemon.store.getEvents("tenant-a", "a-run"),
      ...daemon.store.getEvents("tenant-a", "a-env-setup"),
    ]);
    for (const needle of [plaintext, dekA.toString("base64"), dekA.toString("hex"), ciphertext.toString("base64")]) {
      assert.ok(!allEvents.includes(needle), "no secret material in events");
    }
    const dbBytes = readFileSync(join(dataDir, "events.db"));
    assert.ok(!dbBytes.includes(plaintext), "no plaintext in the store file");
    assert.ok(!dbBytes.includes(dekA.toString("hex")), "no DEK in the store file");

  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("daemon tenant flow: DEK expires after its TTL and pull reports the key unavailable", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-tenant-vault-ttl-"));
  const fake = new FakeSecretManager();
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: {},
    secretManager: fake.client(),
    vaultDekTtlMs: 80,
  });
  daemon.start();
  try {
    const tenantA = tenantPrincipal("tenant-a");
    const dek = randomBytes(32);
    seedTenantEnv(daemon, "tenant-a", "ttl-env");
    await daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", undefined, encryptTenantSecret(dek, "ttl-value", "CAC_VAULT_ALPHA"));
    await daemon.setVaultBinding("ttl-env", "CAC_VAULT_ALPHA", true, tenantA);
    const cred = await seedRunCredential(daemon, "tenant-a", "ttl-run", "ttl-env");

    const { expiresAt } = daemon.putVaultDek(tenantA, dek);
    assert.ok(expiresAt > Date.now(), "unlock returns a future expiry");
    assert.ok(expiresAt - Date.now() <= 80, "expiry honors the injected TTL");
    const before = await daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(before.secrets, { CAC_VAULT_ALPHA: "ttl-value" });

    await new Promise((r) => setTimeout(r, 130));
    const after = await daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(after.secrets, {});
    assert.deepEqual(after.unavailable, [{ name: "CAC_VAULT_ALPHA", reason: "vault key unavailable" }]);
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("daemon tenant flow unconfigured: catalog [], bind and upload reject plainly, pull reports the store", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-tenant-vault-off-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: { CAC_VAULT_ALPHA: "operator-value" },
  });
  daemon.start();
  try {
    const tenantA = tenantPrincipal("tenant-a");
    seedTenantEnv(daemon, "tenant-a", "off-env");
    assert.deepEqual(await daemon.listVaultSecretNamesFor(tenantA), []);
    await assert.rejects(
      () => daemon.putTenantSecretCiphertext(tenantA, "CAC_VAULT_ALPHA", undefined, randomBytes(32)),
      /secret store is not configured/,
    );
    await assert.rejects(() => daemon.setVaultBinding("off-env", "CAC_VAULT_ALPHA", true, tenantA), /secret store is not configured/);

    daemon.store.appendEvent({
      tenant_id: "tenant-a",
      session_id: "off-env-setup",
      seq: 2,
      type: "env.secret_bound",
      ts: new Date().toISOString(),
      payload: { environment: "off-env", secret_name: "CAC_VAULT_ALPHA", source: "dashboard" },
    });
    const cred = await seedRunCredential(daemon, "tenant-a", "off-run", "off-env");
    const pull = await daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(pull.secrets, {});
    assert.deepEqual(pull.unavailable, [{ name: "CAC_VAULT_ALPHA", reason: "secret store is not configured" }]);
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("dashboard tenant vault HTTP: catalog own-only, ciphertext upload, unlock, bind", { timeout: 120_000 }, async () => {
  const fake = new FakeSecretManager();
  const h = await makeTestHarness({
    dataDirPrefix: "cac-tenant-vault-http-",
    secretManager: fake.client(),
    vaultEnv: { CAC_VAULT_ALPHA: "operator-value" },
  });
  const dek = randomBytes(32);
  const ciphertext = encryptTenantSecret(dek, "http-tenant-value", "http-alias");
  try {
    seedTenantEnv(h.daemon, "tenant-a", "http-env");
    const jsonA = { ...h.asA, "content-type": "application/json" };

    // Operator cannot unlock or upload.
    const unlockOwner = await fetch(h.base + "/api/vault/unlock", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: JSON.stringify({ dek_b64: dek.toString("base64") }),
    });
    assert.equal(unlockOwner.status, 400);
    await unlockOwner.text();
    const uploadOwner = await fetch(h.base + "/api/vault/secrets/CAC_VAULT_ALPHA/ciphertext", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: JSON.stringify({ ciphertext_b64: ciphertext.toString("base64") }),
    });
    assert.equal(uploadOwner.status, 400);
    await uploadOwner.text();

    // Non-base64 and wrong-length DEK reject plainly.
    const badB64 = await fetch(h.base + "/api/vault/secrets/CAC_VAULT_ALPHA/ciphertext", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ ciphertext_b64: "not!!base64" }),
    });
    assert.equal(badB64.status, 400);
    await badB64.text();
    const badDek = await fetch(h.base + "/api/vault/unlock", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ dek_b64: Buffer.alloc(8).toString("base64") }),
    });
    assert.equal(badDek.status, 400);
    await badDek.text();

    // Upload as tenant A.
    const upload = await fetch(h.base + "/api/vault/secrets/CAC_VAULT_ALPHA/ciphertext", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ ciphertext_b64: ciphertext.toString("base64"), alias: "http-alias" }),
    });
    assert.equal(upload.status, 201);
    assert.deepEqual(await upload.json(), { ok: true });
    const stored = fake.secrets.get(tenantSecretId("tenant-a", "CAC_VAULT_ALPHA"));
    assert.ok(stored?.versions[0].equals(ciphertext), "ciphertext stored verbatim");

    // Catalogs are own-only.
    const catA = await fetch(h.base + "/api/vault/secrets", { headers: h.asA });
    assert.equal(catA.status, 200);
    assert.deepEqual(await catA.json(), { names: ["CAC_VAULT_ALPHA"] });
    const catB = await fetch(h.base + "/api/vault/secrets", { headers: h.asB });
    assert.equal(catB.status, 200);
    assert.deepEqual(await catB.json(), { names: [] });
    const catOwner = await fetch(h.base + "/api/vault/secrets", { headers: h.asOwner });
    assert.deepEqual(await catOwner.json(), { names: ["CAC_VAULT_ALPHA"] });

    // Env payload stamps the tenant catalog (cache warm from the GET above).
    const envDetail = await fetch(h.base + "/api/environments/http-env", { headers: h.asA });
    assert.equal(envDetail.status, 200);
    assert.deepEqual(((await envDetail.json()) as { vault_secret_names: string[] }).vault_secret_names, ["CAC_VAULT_ALPHA"]);

    // Bind own env as tenant A via HTTP.
    const bind = await fetch(h.base + "/api/environments/http-env/vault-secrets/bind", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ secret_name: "CAC_VAULT_ALPHA" }),
    });
    assert.equal(bind.status, 201);
    await bind.text();

    // Unlock as tenant A, then pull through the daemon credential path.
    const unlock = await fetch(h.base + "/api/vault/unlock", {
      method: "POST",
      headers: jsonA,
      body: JSON.stringify({ dek_b64: dek.toString("base64") }),
    });
    assert.equal(unlock.status, 200);
    const unlockBody = (await unlock.json()) as { ok: boolean; expires_at: string };
    assert.equal(unlockBody.ok, true);
    assert.ok(Date.parse(unlockBody.expires_at) > Date.now());

    const cred = await seedRunCredential(h.daemon, "tenant-a", "http-run", "http-env");
    const pull = await h.daemon.pullVaultSecretsByCredential(cred);
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: "http-tenant-value" });

    // No DEK or plaintext in folded events.
    const eventsJson = JSON.stringify(h.daemon.store.getEnvironmentEvents("tenant-a"));
    assert.ok(!eventsJson.includes(dek.toString("base64")));
    assert.ok(!eventsJson.includes("http-tenant-value"));
  } finally {
    await cleanupTestHarness(h);
  }
});

test("config gcp: SA JSON env and key file resolve; redacted print masks key material", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-gcp-"));
  const { privatePem } = makeKeypair();
  try {
    const fromEnv = loadConfig({
      cwd,
      env: {
        CAC_GCP_SERVICE_ACCOUNT_KEY_JSON: JSON.stringify({ client_email: SA_EMAIL, private_key: privatePem }),
      },
    });
    assert.equal(fromEnv.gcp.serviceAccountEmail, SA_EMAIL);
    assert.equal(fromEnv.gcp.serviceAccountPrivateKeyPem, privatePem);
    assert.equal(fromEnv.gcp.secretManagerProjectId, fromEnv.firebase.projectId);
    const redacted = formatRedactedConfig(fromEnv);
    const serialized = JSON.stringify(redacted);
    assert.ok(!serialized.includes(privatePem.slice(30, 90)), "private key material masked in the redacted print");
    assert.equal((redacted.gcp as { serviceAccountPrivateKeyPem: string }).serviceAccountPrivateKeyPem, "***");
    assert.equal((redacted.gcp as { serviceAccountKeyJson: string }).serviceAccountKeyJson, "***");

    const keyPath = join(cwd, "sa.json");
    writeFileSync(keyPath, JSON.stringify({ client_email: SA_EMAIL, private_key: privatePem }));
    const fromFile = loadConfig({
      cwd,
      env: { CAC_GCP_SERVICE_ACCOUNT_KEY_FILE: keyPath, CAC_GCP_SECRET_MANAGER_PROJECT_ID: "other-project" },
    });
    assert.equal(fromFile.gcp.serviceAccountEmail, SA_EMAIL);
    assert.equal(fromFile.gcp.serviceAccountPrivateKeyPem, privatePem);
    assert.equal(fromFile.gcp.secretManagerProjectId, "other-project");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

void test("dashboard tenant vault HTTP: admin-claim operator unlocks and uploads its own tenant vault (ENC-1127)", { timeout: 120_000 }, async () => {
  const fake = new FakeSecretManager();
  const h = await makeTestHarness({
    dataDirPrefix: "cac-enc1127-vault-",
    secretManager: fake.client(),
    vaultEnv: { CAC_VAULT_ALPHA: "operator-value" },
  });
  const adminUid = "admin-uid-vault";
  const asAdmin = { authorization: `Bearer ${makeTokenWithClaims({ admin: true }, { sub: adminUid })}`, "content-type": "application/json" };
  const dek = randomBytes(32);
  const ciphertext = encryptTenantSecret(dek, "admin-tenant-value", "admin-alias");
  try {
    const upload = await fetch(h.base + "/api/vault/secrets/CAC_VAULT_ALPHA/ciphertext", {
      method: "POST",
      headers: asAdmin,
      body: JSON.stringify({ ciphertext_b64: ciphertext.toString("base64"), alias: "admin-alias" }),
    });
    assert.equal(upload.status, 201);
    assert.ok(fake.secrets.get(tenantSecretId(adminUid, "CAC_VAULT_ALPHA"))?.versions[0].equals(ciphertext));

    const unlock = await fetch(h.base + "/api/vault/unlock", {
      method: "POST",
      headers: asAdmin,
      body: JSON.stringify({ dek_b64: dek.toString("base64") }),
    });
    assert.equal(unlock.status, 200);
    await unlock.text();

    // Break-glass stays rejected on both routes.
    const unlockOwner = await fetch(h.base + "/api/vault/unlock", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: JSON.stringify({ dek_b64: dek.toString("base64") }),
    });
    assert.equal(unlockOwner.status, 400);
    assert.deepEqual(await unlockOwner.json(), { error: "vault unlock is tenant-only" });

    const uploadOwner = await fetch(h.base + "/api/vault/secrets/CAC_VAULT_ALPHA/ciphertext", {
      method: "POST",
      headers: { ...h.asOwner, "content-type": "application/json" },
      body: JSON.stringify({ ciphertext_b64: ciphertext.toString("base64") }),
    });
    assert.equal(uploadOwner.status, 400);
    assert.deepEqual(await uploadOwner.json(), { error: "vault ciphertext upload is tenant-only" });
  } finally {
    await cleanupTestHarness(h);
  }
});

