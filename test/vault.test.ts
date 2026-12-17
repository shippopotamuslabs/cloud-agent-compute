// Tests for the vault (GitHub App auth plan, 2026-12-06):
//  - Prefix filtering: only CAC_VAULT_* names are listed/bindable; the
//    daemon's own credentials (SPRITES_TOKEN and friends) never appear.
//  - Binding fold + validation through env.secret_bound/env.secret_unbound
//    events on the environment's setup-session log.
//  - Bootstrap one-time exchange: a token exchanges exactly once, wrong
//    tokens fail, and neither token nor credential ever lands in the
//    persisted store file or the session event log.
//  - Pull scoping: a session pulls only its own environment's bindings.
//  - GitHub minting: the app key never leaves the daemon; the pull
//    returns a repository-scoped installation token minted with the
//    documented request shape (verified JWT, repository_ids,
//    contents + pull_requests permissions) against a fake GitHub API.
//  - HTTP surface: vault endpoints live in their own credential domain
//    (dashboard password rejected there, vault credential required),
//    dashboard bind route + names list behind dashboard auth.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon } from "../src/daemon.js";
import { ownerBreakglassPrincipal, tenantPrincipal } from "../src/principal.js";
import type { SessionEvent } from "../src/types.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import {
  GITHUB_APP_KEY_SECRET,
  GitHubAppMinter,
  VaultAuthError,
  VaultValidationError,
  hashVaultToken,
  isVaultSecretName,
  listVaultSecretNames,
  newVaultToken,
} from "../src/vault.js";

const DASH_TOKEN = "vault-test-dashboard-token";

function parseTool(result: any): any {
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

function makeKeypair(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

interface RecordedCall {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

/**
 * Fake GitHub API: records calls, resolves repo id 4242, mints a fake
 * token. Installations route per id (ENC-808): 987 is the operator
 * config installation, 555/666 are tenant installations, 999 is
 * suspended, anything else is unknown (404 on both the installation
 * lookup and access_tokens).
 */
const FAKE_INSTALLATIONS: Record<string, { login: string; id: number; suspended?: boolean }> = {
  "987": { login: "shippopotamuslabs", id: 111 },
  "555": { login: "tenant-a-org", id: 777 },
  "666": { login: "tenant-b-org", id: 888 },
  "999": { login: "suspended-org", id: 999, suspended: true },
};

function fakeGitHub(calls: RecordedCall[]): typeof fetch {
  const impl = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown = null;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    calls.push({ url: u, method: init?.method ?? "GET", authorization: headers.authorization ?? null, body });
    const installation = u.match(/\/app\/installations\/([^/]+)(\/access_tokens)?$/);
    if (installation && !installation[2]) {
      const known = FAKE_INSTALLATIONS[installation[1]];
      if (!known) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response(
        JSON.stringify({
          id: Number(installation[1]),
          account: { login: known.login, id: known.id },
          suspended_at: known.suspended ? "2026-12-06T00:00:00Z" : null,
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/repos/shippopotamuslabs/stratum")) {
      // Repository resources reject app JWTs, exactly like real GitHub:
      // only the broad installation token from step 1 may read them.
      if (headers.authorization !== "Bearer " + "fake-broad-token") {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: 4242 }), { status: 200 });
    }
    if (u.includes("/access_tokens")) {
      const known = installation ? FAKE_INSTALLATIONS[installation[1]] : undefined;
      if (!known || known.suspended) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      const restricted = (body as { repository_ids?: unknown } | null)?.repository_ids !== undefined;
      return new Response(
        JSON.stringify({
          token: restricted ? "fake-minted-token" : "fake-broad-token",
          expires_at: "2026-12-06T18:00:00Z",
        }),
        { status: 201 },
      );
    }
    if (u.includes("/access_tokens")) {
      return new Response(
        JSON.stringify({ token: "ghs_fake_installation_token", expires_at: "2026-12-06T18:00:00Z" }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ message: "unexpected" }), { status: 404 });
  };
  return impl as unknown as typeof fetch;
}

async function publishEnvironment(mcp: McpServer, daemon: Daemon, name: string): Promise<string> {
  const setup = parseTool(await mcp.callTool("env.setup_start", { environment: name }));
  const sid = setup.session_id as string;
  await mcp.callTool("env.set_script", { session_id: sid, script: "#!/bin/bash\necho vault-test\n" });
  const req = parseTool(await mcp.callTool("env.request_approval", { session_id: sid }));
  await daemon.appendEnvDecision(name, "approved", {
    script_revision: req.script_revision,
    script_sha256: req.script_sha256,
  }, ownerBreakglassPrincipal(daemon.tenantId));
  await mcp.callTool("env.publish", { session_id: sid });
  for (let i = 0; i < 400; i++) {
    const st = parseTool(await mcp.callTool("env.get", { environment: name }));
    if (st.status === "published") return sid;
    if (st.status !== "publishing") throw new Error(`unexpected publish status: ${st.status}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`environment ${name} did not finish publishing`);
}

test("prefix filtering: only CAC_VAULT_ names are vault secrets", () => {
  const env: NodeJS.ProcessEnv = {
    CAC_VAULT_ALPHA: "a",
    CAC_VAULT_GITHUB_APP_KEY: "k",
    CAC_VAULT_BETA_2: "b",
    SPRITES_TOKEN: "daemon-credential",
    CAC_DASHBOARD_PASSWORD: "daemon-credential",
    CAC_VAULT: "missing the trailing segment",
    CAC_VAULT_lowercase: "not a valid vault name",
    PATH: "/usr/bin",
  };
  assert.deepEqual(listVaultSecretNames(env), ["CAC_VAULT_ALPHA", "CAC_VAULT_BETA_2", "CAC_VAULT_GITHUB_APP_KEY"]);
  assert.equal(isVaultSecretName("CAC_VAULT_ALPHA"), true);
  assert.equal(isVaultSecretName("SPRITES_TOKEN"), false);
  assert.equal(isVaultSecretName("CAC_VAULT_"), false);
  assert.equal(isVaultSecretName("CAC_VAULT_lowercase"), false);
  assert.equal(isVaultSecretName(42), false);
});

test("minting request shape: broad token, lookup, narrowed token (contents + pull_requests)", async () => {
  const { privatePem, publicPem } = makeKeypair();
  const calls: RecordedCall[] = [];
  const minter = new GitHubAppMinter({
    appId: "123456",
    installationId: "987",
    privateKeyPem: privatePem,
    apiUrl: "https://github.fake",
    fetchFn: fakeGitHub(calls),
  });
  const out = await minter.mintRepoToken("shippopotamuslabs/stratum");
  assert.equal(out.token, "fake-minted-token");
  assert.equal(out.repository, "shippopotamuslabs/stratum");
  assert.equal(calls.length, 3);

  // Call 1: broad installation token carrying a verifiable app JWT.
  assert.equal(calls[0].url, "https://github.fake/app/installations/987/access_tokens");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, {
    permissions: { contents: "write", pull_requests: "write" },
  });
  const jwt = (calls[0].authorization ?? "").slice(7);
  const [h, p, sig] = jwt.split(".");
  const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  assert.equal(header.alg, "RS256");
  assert.equal(payload.iss, "123456");
  assert.ok(payload.exp - payload.iat <= 600, "JWT lifetime within GitHub's 10 minute cap");
  const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicPem, Buffer.from(sig, "base64url"));
  assert.equal(ok, true, "JWT signature verifies against the app public key");

  // Call 2: repository lookup with the broad installation token.
  assert.equal(calls[1].url, "https://github.fake/repos/shippopotamuslabs/stratum");
  assert.equal(calls[1].authorization, "Bearer " + "fake-broad-token");

  // Call 3: installation token restricted to the resolved repository id.
  assert.equal(calls[2].url, "https://github.fake/app/installations/987/access_tokens");
  assert.equal(calls[2].method, "POST");
  assert.deepEqual(calls[2].body, {
    repository_ids: [4242],
    permissions: { contents: "write", pull_requests: "write" },
  });

  await assert.rejects(() => minter.mintRepoToken("not a slug"), VaultValidationError);
});

test("binding fold and validation through the setup-session log", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-vault-bind-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    vaultEnv: { CAC_VAULT_ALPHA: "alpha-value", SPRITES_TOKEN: "daemon-only" },
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  try {
    const setup = parseTool(await mcp.callTool("env.setup_start", { environment: "bind-env" }));
    const sid = setup.session_id as string;

    // Daemon credential names and malformed names are rejected.
    await assert.rejects(() => daemon.setVaultBinding("bind-env", "SPRITES_TOKEN", true, ownerBreakglassPrincipal(daemon.tenantId)), VaultValidationError);
    await assert.rejects(() => daemon.setVaultBinding("bind-env", "CAC_VAULT_lowercase", true, ownerBreakglassPrincipal(daemon.tenantId)), VaultValidationError);
    // A prefixed name with no value on the daemon is rejected at bind time.
    await assert.rejects(() => daemon.setVaultBinding("bind-env", "CAC_VAULT_MISSING", true, ownerBreakglassPrincipal(daemon.tenantId)), VaultValidationError);
    // Unknown environment is rejected.
    await assert.rejects(() => daemon.setVaultBinding("no-such-env", "CAC_VAULT_ALPHA", true, ownerBreakglassPrincipal(daemon.tenantId)), /unknown environment/);

    const bound = await daemon.setVaultBinding("bind-env", "CAC_VAULT_ALPHA", true, ownerBreakglassPrincipal(daemon.tenantId));
    assert.deepEqual(bound, { environment: "bind-env", secret_name: "CAC_VAULT_ALPHA", bound: true, changed: true });

    let state = parseTool(await mcp.callTool("env.get", { environment: "bind-env" }));
    assert.deepEqual(state.vault_secrets, ["CAC_VAULT_ALPHA"]);
    assert.deepEqual(state.vault_secret_names, ["CAC_VAULT_ALPHA"]);

    // Re-binding is a no-op and appends no second event.
    const again = await daemon.setVaultBinding("bind-env", "CAC_VAULT_ALPHA", true, ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(again.changed, false);
    const boundEvents = daemon.store
      .getEvents("test-tenant", sid)
      .filter((e) => e.type === "env.secret_bound");
    assert.equal(boundEvents.length, 1);
    assert.deepEqual(boundEvents[0].payload, {
      environment: "bind-env",
      secret_name: "CAC_VAULT_ALPHA",
      source: "dashboard",
    });

    const unbound = await daemon.setVaultBinding("bind-env", "CAC_VAULT_ALPHA", false, ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(unbound.changed, true);
    state = parseTool(await mcp.callTool("env.get", { environment: "bind-env" }));
    assert.deepEqual(state.vault_secrets, []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("pull scoping: a session pulls only its own environment's bindings", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-vault-scope-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    vaultEnv: { CAC_VAULT_ALPHA: "alpha-value", CAC_VAULT_BETA: "beta-value" },
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  try {
    parseTool(await mcp.callTool("env.setup_start", { environment: "scope-a" }));
    parseTool(await mcp.callTool("env.setup_start", { environment: "scope-b" }));
    await daemon.setVaultBinding("scope-a", "CAC_VAULT_ALPHA", true, ownerBreakglassPrincipal(daemon.tenantId));
    await daemon.setVaultBinding("scope-b", "CAC_VAULT_BETA", true, ownerBreakglassPrincipal(daemon.tenantId));

    // Seed run sessions directly in the store: pull enforcement reads the
    // session record's environment and the folded bindings.
    const seedSession = async (environment: string): Promise<string> => {
      const sessionId = `seeded-${environment}`;
      daemon.store.registerSession({
        tenant_id: "test-tenant",
        session_id: sessionId,
        environment,
        project: "scope-test",
        provider: "local",
        provider_ref: "seeded",
        workdir: dataDir,
        kind: "run",
      });
      const token = newVaultToken();
      daemon.store.putVaultBootstrap({
        tenant_id: "test-tenant",
        session_id: sessionId,
        environment,
        bootstrap_hash: hashVaultToken(token),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      const exchanged = await daemon.exchangeVaultBootstrap(sessionId, token, ownerBreakglassPrincipal(daemon.tenantId));
      return exchanged.credential;
    };

    const credA = await seedSession("scope-a");
    const credB = await seedSession("scope-b");

    const pullA = await daemon.pullVaultSecrets(credA, ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(pullA.environment, "scope-a");
    assert.deepEqual(pullA.secrets, { CAC_VAULT_ALPHA: "alpha-value" });
    assert.equal(pullA.github_installation_token, null);

    const pullB = await daemon.pullVaultSecrets(credB, ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(pullB.environment, "scope-b");
    assert.deepEqual(pullB.secrets, { CAC_VAULT_BETA: "beta-value" });

    await assert.rejects(() => daemon.pullVaultSecrets("not-a-credential", ownerBreakglassPrincipal(daemon.tenantId)), VaultAuthError);
    await assert.rejects(() => daemon.pullVaultSecrets("", ownerBreakglassPrincipal(daemon.tenantId)), VaultAuthError);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("end to end: create, exchange once, pull, mint, HTTP surface", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-vault-e2e-"));
  const { privatePem } = makeKeypair();
  const ghCalls: RecordedCall[] = [];
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    vaultEnv: {
      CAC_VAULT_ALPHA: "alpha-value",
      [GITHUB_APP_KEY_SECRET]: privatePem,
      SPRITES_TOKEN: "daemon-only",
    },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      environmentRepos: { "vault-e2e": "shippopotamuslabs/stratum" },
      fetchFn: fakeGitHub(ghCalls),
    },
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  let dash: RunningDashboard | null = null;
  try {
    await publishEnvironment(mcp, daemon, "vault-e2e");
    await daemon.setVaultBinding("vault-e2e", "CAC_VAULT_ALPHA", true, ownerBreakglassPrincipal(daemon.tenantId));
    await daemon.setVaultBinding("vault-e2e", GITHUB_APP_KEY_SECRET, true, ownerBreakglassPrincipal(daemon.tenantId));

    // ---- session.create delivers a bootstrap token out of band ----
    // Named-environment sessions issue at the running transition, so
    // wait for provisioning to finish before reading the file.
    const waitForRunning = async (sid: string): Promise<void> => {
      for (let i = 0; i < 400; i++) {
        const st = parseTool(await mcp.callTool("session.get_state", { session_id: sid }));
        if (st.status === "running") return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`session ${sid} did not reach running`);
    };
    const created = parseTool(
      await mcp.callTool("session.create", { environment: "vault-e2e", project: "shippopotamuslabs/stratum" }),
    );
    const sessionId = created.session_id as string;
    const bootstrapFile = created.vault_bootstrap_file as string;
    assert.ok(bootstrapFile, "create returns the bootstrap file path");
    await waitForRunning(sessionId);
    const bootstrapToken = readFileSync(bootstrapFile, "utf8");
    assert.ok(bootstrapToken.length >= 32, "bootstrap token delivered through the file channel");

    // The token appears in no event of the session log.
    const logJson = JSON.stringify(daemon.store.getEvents("test-tenant", sessionId));
    assert.ok(!logJson.includes(bootstrapToken), "bootstrap token stays out of the event log");

    // ---- exchange: exactly once ----
    await assert.rejects(() => daemon.exchangeVaultBootstrap(sessionId, "wrong-token", ownerBreakglassPrincipal(daemon.tenantId)), VaultAuthError);
    const exchanged = await daemon.exchangeVaultBootstrap(sessionId, bootstrapToken, ownerBreakglassPrincipal(daemon.tenantId));
    assert.equal(exchanged.session_id, sessionId);
    assert.equal(exchanged.environment, "vault-e2e");
    assert.ok(exchanged.credential.length >= 32);
    await assert.rejects(() => daemon.exchangeVaultBootstrap(sessionId, bootstrapToken, ownerBreakglassPrincipal(daemon.tenantId)), VaultAuthError);

    // ---- pull: scoped values plus a minted token, key stays home ----
    const pull = await daemon.pullVaultSecrets(exchanged.credential, ownerBreakglassPrincipal(daemon.tenantId));
    assert.deepEqual(pull.secrets, { CAC_VAULT_ALPHA: "alpha-value" });
    assert.equal(pull.github_installation_token?.token, "fake-minted-token");
    assert.equal(pull.github_installation_token?.repository, "shippopotamuslabs/stratum");
    const pullJson = JSON.stringify(pull);
    assert.ok(!pullJson.includes("PRIVATE KEY"), "app key never appears in a pull result");
    assert.ok(!pullJson.includes(privatePem.slice(40, 80)), "no key material in a pull result");
    assert.equal(ghCalls.length, 3, "one mint performs the broad create, the lookup, and the narrowed create");

    // Neither the bootstrap token nor the credential is anywhere in the
    // persisted store file.
    const dbPath = join(dataDir, "events.db");
    const dbBytes = readFileSync(dbPath);
    assert.ok(!dbBytes.includes(bootstrapToken), "bootstrap token stays out of the store file");
    assert.ok(!dbBytes.includes(exchanged.credential), "session credential stays out of the store file");
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      const walBytes = readFileSync(walPath);
      assert.ok(!walBytes.includes(bootstrapToken), "bootstrap token stays out of the WAL");
      assert.ok(!walBytes.includes(exchanged.credential), "session credential stays out of the WAL");
    }

    // ---- HTTP surface ----
    dash = await startDashboard(daemon, { token: DASH_TOKEN, port: 0 });
    const base = `http://127.0.0.1:${dash.port}`;
    const dashHeaders = { authorization: `Bearer ${DASH_TOKEN}`, "content-type": "application/json" };

    // Pull with no credential: 401.
    const noCred = await fetch(`${base}/api/vault/pull`, { method: "POST" });
    assert.equal(noCred.status, 401);
    await noCred.text();

    // The dashboard password is the wrong credential domain for the vault.
    const dashCred = await fetch(`${base}/api/vault/pull`, {
      method: "POST",
      headers: { authorization: `Bearer ${DASH_TOKEN}` },
    });
    assert.equal(dashCred.status, 401);
    await dashCred.text();

    // A fresh session exchanges and pulls over HTTP.
    const created2 = parseTool(
      await mcp.callTool("session.create", { environment: "vault-e2e", project: "shippopotamuslabs/stratum" }),
    );
    await waitForRunning(created2.session_id as string);
    const token2 = readFileSync(created2.vault_bootstrap_file as string, "utf8");
    const exRes = await fetch(`${base}/api/vault/exchange`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: created2.session_id, bootstrap_token: token2 }),
    });
    assert.equal(exRes.status, 200);
    const exBody = (await exRes.json()) as { credential: string };
    assert.ok(exBody.credential.length >= 32);

    const pullRes = await fetch(`${base}/api/vault/pull`, {
      method: "POST",
      headers: { authorization: `Bearer ${exBody.credential}` },
    });
    assert.equal(pullRes.status, 200);
    const pullBody = (await pullRes.json()) as { secrets: Record<string, string> };
    assert.deepEqual(pullBody.secrets, { CAC_VAULT_ALPHA: "alpha-value" });

    // Names list and bind route sit behind dashboard auth.
    const noAuthNames = await fetch(`${base}/api/vault/secrets`);
    assert.equal(noAuthNames.status, 401);
    await noAuthNames.text();
    const namesRes = await fetch(`${base}/api/vault/secrets`, { headers: dashHeaders });
    assert.equal(namesRes.status, 200);
    const namesBody = (await namesRes.json()) as { names: string[] };
    assert.deepEqual(namesBody.names, ["CAC_VAULT_ALPHA", GITHUB_APP_KEY_SECRET]);

    const unbindRes = await fetch(`${base}/api/environments/vault-e2e/vault-secrets/unbind`, {
      method: "POST",
      headers: dashHeaders,
      body: JSON.stringify({ secret_name: "CAC_VAULT_ALPHA" }),
    });
    assert.equal(unbindRes.status, 201);
    await unbindRes.text();
    const afterUnbind = await daemon.pullVaultSecrets(exBody.credential, ownerBreakglassPrincipal(daemon.tenantId));
    assert.deepEqual(afterUnbind.secrets, {}, "unbinding takes effect on the next pull");

    const badBind = await fetch(`${base}/api/environments/vault-e2e/vault-secrets/bind`, {
      method: "POST",
      headers: dashHeaders,
      body: JSON.stringify({ secret_name: "SPRITES_TOKEN" }),
    });
    assert.equal(badBind.status, 400);
    await badBind.text();
  } finally {
    if (dash) await dash.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("tenant-principal setVaultBinding keeps operator semantics on the operator tenant (ENC-807)", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-vault-tenant-bind-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "test-tenant",
    vaultEnv: { CAC_VAULT_ALPHA: "alpha-value", SPRITES_TOKEN: "daemon-only" },
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  try {
    parseTool(await mcp.callTool("env.setup_start", { environment: "bind-env" }));
    // A tenant principal whose tenant is the operator tenant owns the
    // env-sourced catalog: names validate exactly like the operator.
    const tenant = tenantPrincipal(daemon.tenantId);
    await assert.rejects(() => daemon.setVaultBinding("bind-env", "SPRITES_TOKEN", true, tenant), VaultValidationError);
    await assert.rejects(() => daemon.setVaultBinding("bind-env", "CAC_VAULT_lowercase", true, tenant), VaultValidationError);
    await assert.rejects(() => daemon.setVaultBinding("bind-env", "CAC_VAULT_MISSING", true, tenant), VaultValidationError);
    const bound = await daemon.setVaultBinding("bind-env", "CAC_VAULT_ALPHA", true, tenant);
    assert.equal(bound.changed, true);

    // Owner semantics unchanged.
    await assert.rejects(
      () => daemon.setVaultBinding("bind-env", "CAC_VAULT_MISSING", true, ownerBreakglassPrincipal(daemon.tenantId)),
      VaultValidationError,
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("pull gate: an unconfigured non-owner tenant receives no values and no GitHub token (ENC-807)", { timeout: 60_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-vault-pull-gate-"));
  const { privatePem } = makeKeypair();
  const ghCalls: RecordedCall[] = [];
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    vaultEnv: {
      CAC_VAULT_ALPHA: "alpha-value",
      [GITHUB_APP_KEY_SECRET]: privatePem,
    },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      environmentRepos: { "owner-env": "shippopotamuslabs/stratum", "tenant-env": "shippopotamuslabs/stratum" },
      fetchFn: fakeGitHub(ghCalls),
    },
  });
  daemon.start();
  const mcp = new McpServer(daemon);
  try {
    // Owner env: bindings folded through the daemon's own operator path.
    parseTool(await mcp.callTool("env.setup_start", { environment: "owner-env" }));
    await daemon.setVaultBinding("owner-env", "CAC_VAULT_ALPHA", true, ownerBreakglassPrincipal(daemon.tenantId));
    await daemon.setVaultBinding("owner-env", GITHUB_APP_KEY_SECRET, true, ownerBreakglassPrincipal(daemon.tenantId));

    // Tenant env: seed the folded binding directly in the store, the way
    // a pre-gate binding would sit there (upserted environment plus
    // env.secret_bound events on its setup-session log). The daemon
    // gate must refuse delivery even though the fold carries them.
    daemon.store.upsertEnvironment("tenant-a", "tenant-env", "local");
    daemon.store.registerSession({
      tenant_id: "tenant-a",
      session_id: "tenant-setup-session",
      environment: "tenant-env",
      project: "shippopotamuslabs/stratum",
      provider: "local",
      provider_ref: "seeded",
      workdir: dataDir,
      kind: "setup",
    });
    let seq = 0;
    for (const secret_name of ["CAC_VAULT_ALPHA", GITHUB_APP_KEY_SECRET]) {
      seq += 1;
      const ev: SessionEvent = {
        tenant_id: "tenant-a",
        session_id: "tenant-setup-session",
        seq,
        type: "env.secret_bound",
        ts: new Date().toISOString(),
        payload: { environment: "tenant-env", secret_name, source: "dashboard" },
      };
      daemon.store.appendEvent(ev);
    }
    assert.deepEqual(daemon.store.foldEnvironmentState("tenant-a", "tenant-env")?.vault_secrets, [
      "CAC_VAULT_ALPHA",
      GITHUB_APP_KEY_SECRET,
    ]);

    // Seed run sessions in the store (same way the pull-scoping test
    // does), then exchange their bootstrap tokens once.
    const seedSession = async (tenantId: string, sessionId: string, environment: string): Promise<string> => {
      daemon.store.registerSession({
        tenant_id: tenantId,
        session_id: sessionId,
        environment,
        project: "shippopotamuslabs/stratum",
        provider: "local",
        provider_ref: "seeded",
        workdir: dataDir,
        kind: "run",
      });
      const token = newVaultToken();
      daemon.store.putVaultBootstrap({
        tenant_id: tenantId,
        session_id: sessionId,
        environment,
        bootstrap_hash: hashVaultToken(token),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
      const principal = tenantId === daemon.tenantId ? ownerBreakglassPrincipal(tenantId) : tenantPrincipal(tenantId);
      const exchanged = await daemon.exchangeVaultBootstrap(sessionId, token, principal);
      return exchanged.credential;
    };

    const tenantCred = await seedSession("tenant-a", "tenant-run-session", "tenant-env");
    const tenantPull = await daemon.pullVaultSecrets(tenantCred, tenantPrincipal("tenant-a"));
    assert.deepEqual(tenantPull.secrets, {}, "non-owner tenant receives no operator vault values");
    assert.equal(tenantPull.github_installation_token, null, "no GitHub token is minted for a non-owner tenant");
    // ENC-808: tenant minting exists but tenant-a has no registered
    // installation, so the key name reports plainly unavailable and
    // no GitHub call is made (the operator installation never appears).
    assert.deepEqual(tenantPull.unavailable, [
      { name: "CAC_VAULT_ALPHA", reason: "secret store is not configured" },
      { name: GITHUB_APP_KEY_SECRET, reason: "no github app installation is registered for this tenant" },
    ]);
    const tenantPullJson = JSON.stringify(tenantPull);
    assert.ok(!tenantPullJson.includes("alpha-value"), "no secret value in the tenant pull");
    assert.ok(!tenantPullJson.includes("PRIVATE KEY"), "no key material in the tenant pull");
    assert.equal(ghCalls.length, 0, "GitHub minting is never called for a non-owner tenant");

    // The credential-resolved HTTP entry gates identically.
    const tenantPullByCred = await daemon.pullVaultSecretsByCredential(tenantCred);
    assert.deepEqual(tenantPullByCred.secrets, {});
    assert.equal(tenantPullByCred.github_installation_token, null);
    assert.deepEqual(tenantPullByCred.unavailable, tenantPull.unavailable);
    assert.equal(ghCalls.length, 0);

    // Owner-tenant pull unchanged: values delivered, token minted.
    const ownerCred = await seedSession("owner-tenant", "owner-run-session", "owner-env");
    const ownerPull = await daemon.pullVaultSecrets(ownerCred, ownerBreakglassPrincipal(daemon.tenantId));
    assert.deepEqual(ownerPull.secrets, { CAC_VAULT_ALPHA: "alpha-value" });
    assert.equal(ownerPull.github_installation_token?.token, "fake-minted-token");
    assert.deepEqual(ownerPull.unavailable, []);
    assert.equal(ghCalls.length, 3, "owner pull still mints through the fake GitHub API");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
