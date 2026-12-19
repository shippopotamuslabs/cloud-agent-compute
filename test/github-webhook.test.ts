// ENC-1023 P2-B: the installation webhook verifies HMAC over the raw
// body before acting; bad/missing signatures and an unconfigured
// secret write nothing, unknown installations never auto-bind, and
// bound-tenant effects are set-based (redelivery-safe).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { tenantPrincipal } from "../src/principal.js";
import { encryptGitHubOAuthTokens, GITHUB_OAUTH_TOKENS_SECRET } from "../src/github-oauth.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import { cleanupTestHarness, makeTestHarness } from "./helpers/dashboard-harness.js";
import { InMemorySecretManager, makeKeypair } from "./helpers/tenant-vault.js";

const WEBHOOK_SECRET = "test-webhook-secret-obviously-fake", STATE_SECRET = "test-state-secret";
const sign = (raw: string) => `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(raw, "utf8").digest("hex")}`;
const payload = (action: string, id: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ action, installation: { id, account: { login: "tenant-a-org", id: 777 } }, ...extra });

async function makeHarness(webhookSecret: string | null = WEBHOOK_SECRET) {
  const sm = new InMemorySecretManager();
  const { privatePem } = makeKeypair();
  const h = await makeTestHarness({ dataDirPrefix: "cac-enc1023wh-", secretManager: sm, vaultEnv: { [GITHUB_APP_KEY_SECRET]: privatePem },
    github: { appId: "6089607", apiUrl: "https://github.fake", oauthClientId: "Iv-test", oauthClientSecret: "test-client-secret", oauthStateSecret: STATE_SECRET, oauthCallbackOrigin: "https://cac.enclave-app.com", webhookSecret: webhookSecret ?? undefined } });
  const now = new Date().toISOString(), store = h.daemon.store;
  assert.equal(store.registerGitHubInstallation("tenant-a", { installationId: "555", accountLogin: "tenant-a-org", accountId: "777", createdAt: now }), true);
  store.putGitHubOAuthConnection("tenant-a", "555", "tenant-a-org", "connected", now);
  await sm.putCiphertext("tenant-a", GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET,
    encryptGitHubOAuthTokens(STATE_SECRET, { accessToken: "[REDACTED]", refreshToken: "[REDACTED]", accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(), refreshExpiresAt: null }));
  return { h, sm };
}

const post = (h: Awaited<ReturnType<typeof makeHarness>>["h"], raw: string, event: string, sig?: string) =>
  fetch(h.base + "/auth/github/webhook", { method: "POST", headers: { "content-type": "application/json", "x-github-event": event, ...(sig === undefined ? {} : { "x-hub-signature-256": sig }) }, body: raw });
const snapshot = (h: Awaited<ReturnType<typeof makeHarness>>["h"]) => ({
  installation: h.daemon.store.getGitHubInstallation("tenant-a"),
  connection: h.daemon.store.getGitHubOAuthConnection("tenant-a"),
  repositories: h.daemon.store.listGitHubInstallationRepositories("tenant-a"),
});

test("webhook: missing/bad/tampered signatures are 401 with zero writes; unknown installation and event are 200 no-ops", { timeout: 120_000 }, async () => {
  const { h } = await makeHarness();
  try {
    const raw = payload("created", 555), before = snapshot(h);
    for (const [label, res] of [
      ["missing", await post(h, raw, "installation")],
      ["bad", await post(h, raw, "installation", `sha256=${"0".repeat(64)}`)],
      ["malformed", await post(h, raw, "installation", "sha256=xyz")],
      ["tampered", await post(h, raw.replace("tenant-a-org", "evil-org"), "installation", sign(raw))],
    ] as const) {
      assert.equal(res.status, 401, label); assert.deepEqual(await res.json(), { error: "unauthorized" }, label);
    }
    assert.deepEqual(snapshot(h), before, "no signature failure wrote anything");

    const unknown = payload("created", 999999);
    let res = await post(h, unknown, "installation", sign(unknown));
    assert.equal(res.status, 200); assert.deepEqual(snapshot(h), before, "unknown installation never auto-binds");
    const ping = JSON.stringify({ zen: "ok" });
    res = await post(h, ping, "ping", sign(ping));
    assert.equal(res.status, 200); assert.deepEqual(snapshot(h), before, "unknown event is a no-op ack");
  } finally { await cleanupTestHarness(h); }
});

test("webhook: bound lifecycle flips status, tracks the repo set, deleted drops repos and trips the gate; redelivery is idempotent", { timeout: 120_000 }, async () => {
  const { h } = await makeHarness();
  const d = h.daemon, a = tenantPrincipal("tenant-a");
  try {
    const gateOpen = async () => (await d.githubConnectUrlIfRequired(a)) === null;
    assert.equal(await gateOpen(), true, "seeded connected tenant passes the gate");

    const added = payload("added", 555, { repositories: [{ full_name: "tenant-a-org/zeta" }, { full_name: "tenant-a-org/alpha" }] });
    let res = await post(h, added, "installation_repositories", sign(added));
    assert.equal(res.status, 200);
    res = await post(h, added, "installation_repositories", sign(added)); // redelivery
    assert.equal(res.status, 200);
    let summary = d.getGitHubInstallationFor(a);
    assert.deepEqual(summary.repositories, ["tenant-a-org/alpha", "tenant-a-org/zeta"], "repo set updated once, sorted");
    assert.equal(summary.connected, true);

    const removed = payload("removed", 555, { repositories: [{ full_name: "tenant-a-org/alpha" }] });
    res = await post(h, removed, "installation_repositories", sign(removed)); assert.equal(res.status, 200);
    assert.deepEqual(d.getGitHubInstallationFor(a).repositories, ["tenant-a-org/zeta"]);

    for (const [action, connected] of [["suspended", false], ["unsuspended", true]] as const) {
      const raw = payload(action, 555);
      res = await post(h, raw, "installation", sign(raw)); assert.equal(res.status, 200);
      assert.equal(d.store.getGitHubOAuthConnection("tenant-a")?.status, connected ? "connected" : "disconnected", action);
      assert.equal(await gateOpen(), connected, `gate ${action}`);
    }

    const recreated = JSON.stringify({ action: "created", installation: { id: 555, account: { login: "tenant-a-renamed", id: 778 } } });
    res = await post(h, recreated, "installation", sign(recreated)); assert.equal(res.status, 200);
    summary = d.getGitHubInstallationFor(a);
    assert.deepEqual([summary.accountLogin, summary.accountId], ["tenant-a-renamed", "778"], "created refreshes the account");

    const deleted = payload("deleted", 555);
    res = await post(h, deleted, "installation", sign(deleted)); assert.equal(res.status, 200);
    summary = d.getGitHubInstallationFor(a);
    assert.equal(summary.installationId, "555", "registration row kept, disconnected");
    assert.equal(summary.connected, false);
    assert.deepEqual(summary.repositories, [], "deleted drops the repo set");
    assert.equal(await gateOpen(), false, "deleted trips the connect gate closed");
    await assert.rejects(() => d.getFreshGitHubAccessToken("tenant-a"), /github sign-in required/);
    res = await post(h, deleted, "installation", sign(deleted)); // redelivery
    assert.equal(res.status, 200);
    assert.deepEqual(d.getGitHubInstallationFor(a).repositories, []);
    assert.equal(d.store.getGitHubOAuthConnection("tenant-a")?.status, "disconnected", "redelivery stays disconnected");
  } finally { await cleanupTestHarness(h); }
});

test("webhook: unconfigured secret fails closed 503 with zero writes", { timeout: 120_000 }, async () => {
  const { h } = await makeHarness(null);
  try {
    const before = snapshot(h), raw = payload("deleted", 555);
    const res = await post(h, raw, "installation", sign(raw));
    assert.equal(res.status, 503); assert.deepEqual(await res.json(), { error: "service unavailable" });
    assert.deepEqual(snapshot(h), before);
  } finally { await cleanupTestHarness(h); }
});
