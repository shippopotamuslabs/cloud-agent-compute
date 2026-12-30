// Gateway tenant assertions (ENC-1336) on /api/* management routes.
//  - the service credential plus a valid tenant assertion reads the
//    asserted tenant's management data, never another tenant's
//  - a tampered assertion fails closed with its typed error code
//  - a bare service bearer never resolves a tenant on /api routes
//  - an assertion without the service credential fails closed
//  - dashboard browser auth (Firebase) stays unchanged

import { test } from "node:test";
import assert from "node:assert/strict";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import { CAC_ASSERTION_HEADER_NAME } from "../src/tenant-assertion.js";
import { cleanupTestHarness, makeTestHarness } from "./helpers/dashboard-harness.js";
import { TEST_ASSERTION_SECRET, craftAssertion } from "./helpers/tenant-assertion.js";
import { fakeGitHubApi, type RecordedGitHubCall } from "./helpers/github-fake.js";
import { InMemorySecretManager, makeKeypair } from "./helpers/tenant-vault.js";

const MCP_TOKEN = "test-mcp-service-credential";

void test("gateway assertion: /api management calls act as the asserted tenant", { timeout: 60_000 }, async () => {
  const { privatePem } = makeKeypair();
  const calls: RecordedGitHubCall[] = [];
  const sm = new InMemorySecretManager();
  const h = await makeTestHarness({
    dataDirPrefix: "cac-api-gateway-assertion-",
    mcpToken: MCP_TOKEN,
    assertionKeyring: { current: { kid: "k1", secret: TEST_ASSERTION_SECRET } },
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
    // Register one installation per tenant through the Firebase path.
    // The fake GitHub API knows 555 for tenant-a and 666 for tenant-b.
    let res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: { ...h.asA, "content-type": "application/json" },
      body: JSON.stringify({ installationId: "555" }),
    });
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as { installationId: string }).installationId, "555");

    res = await fetch(h.base + "/api/account/github-installation", {
      method: "POST",
      headers: { ...h.asB, "content-type": "application/json" },
      body: JSON.stringify({ installationId: "666" }),
    });
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as { installationId: string }).installationId, "666");

    // Valid gateway call: tenant-a assertion reads tenant-a's row.
    res = await fetch(h.base + "/api/account/github-installation", {
      headers: {
        authorization: `Bearer ${MCP_TOKEN}`,
        [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: "tenant-a" }),
      },
    });
    assert.equal(res.status, 200);
    const gatewayBody = (await res.json()) as { installationId: string };
    assert.equal(gatewayBody.installationId, "555");

    // Tampered assertion: fail closed, never the dashboard gate.
    res = await fetch(h.base + "/api/account/github-installation", {
      headers: {
        authorization: `Bearer ${MCP_TOKEN}`,
        [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: "tenant-a", secret: "forged-secret" }),
      },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "assertion_bad_signature" });

    // Bearer only: no assertion, so the dashboard gate refuses it.
    res = await fetch(h.base + "/api/account/github-installation", {
      headers: { authorization: `Bearer ${MCP_TOKEN}` },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "unauthorized: dashboard auth required" });

    // Assertion only: no service credential, refused before verify.
    res = await fetch(h.base + "/api/account/github-installation", {
      headers: { [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: "tenant-a" }) },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: "assertion_without_service_credential" });

    // Cheap regression: Firebase auth still works in the same harness.
    res = await fetch(h.base + "/api/account/github-installation", { headers: h.asA });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { installationId: string }).installationId, "555");
  } finally {
    await cleanupTestHarness(h);
  }
});
