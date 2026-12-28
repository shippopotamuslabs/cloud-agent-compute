// ENC-805 Management API contract: the live dashboard must hold the
// published v1 contract in docs/management-api.md. Every documented
// GET response structurally matches docs/management-api.examples.json
// (same key sets, same primitive types; additive fields must update
// fixture and doc together), documented POST actions return their
// documented statuses, errors are always {error: string}, and
// credential domains stay separate (MCP tokens and the wake token
// answer 401 here; no session-creation surface exists).

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync } from "node:crypto";
import { sha256Hex } from "../src/store.js";
import { GITHUB_APP_KEY_SECRET } from "../src/vault.js";
import { fakeGitHubApi } from "./helpers/github-fake.js";
import { InMemorySecretManager } from "./helpers/tenant-vault.js";
import type { EventType } from "../src/types.js";
import { TEST_OWNER_TENANT as OWNER_TENANT } from "./helpers/firebase-auth.js";
import { CAC_ASSERTION_HEADER_NAME } from "../src/tenant-assertion.js";
import { TEST_ASSERTION_SECRET, craftAssertion } from "./helpers/tenant-assertion.js";
import {
  cleanupTestHarness,
  makeTestHarness,
  type TestDashboardHarness as Harness,
} from "./helpers/dashboard-harness.js";

const MCP_LEGACY = "legacy-mcp-credential";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

function loadFixture(): Record<string, unknown> {
  const fixturePath = fileURLToPath(new URL("../../docs/management-api.examples.json", import.meta.url));
  return JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, unknown>;
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * Structural match: same key sets at every object level and the same
 * primitive type at every leaf. Array elements each match the first
 * fixture element (the fixture carries one canonical element); an
 * empty fixture array accepts any array (used for the legitimately
 * empty vault name lists), while a non-empty fixture array requires a
 * non-empty live array so empty-list regressions fail.
 */
function assertStructural(expected: unknown, actual: unknown, path = "$"): void {
  assert.equal(typeOf(actual), typeOf(expected), `${path}: expected type ${typeOf(expected)}, got ${typeOf(actual)}`);
  if (Array.isArray(expected)) {
    const actualArray = actual as unknown[];
    if (expected.length === 0) return;
    assert.ok(actualArray.length > 0, `${path}: expected a non-empty array`);
    for (const element of actualArray) assertStructural(expected[0], element, `${path}[*]`);
    return;
  }
  if (expected !== null && typeof expected === "object") {
    const expectedKeys = Object.keys(expected).sort();
    const actualKeys = Object.keys(actual as Record<string, unknown>).sort();
    assert.deepEqual(actualKeys, expectedKeys, `${path}: key set drift (fixture and doc must change with the API)`);
    for (const key of expectedKeys) {
      assertStructural(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
    }
  }
}

function assertErrorShape(body: unknown, path: string): void {
  assert.deepEqual(Object.keys(body as Record<string, unknown>), ["error"], `${path}: error body keys`);
  assert.equal(typeof (body as { error: unknown }).error, "string", `${path}: error is a string`);
}

const SCRIPT = "#!/bin/bash\necho ready\n";
const SCRIPT_SHA = sha256Hex(SCRIPT);
const ts = (seconds: number): string => new Date(Date.parse("2026-01-01T00:00:00.000Z") + seconds * 1000).toISOString();

async function makeHarness(): Promise<Harness> {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const appKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  // In-memory ENC-807 secret store fake: tenant A owns one example name.
  const secretManager = new InMemorySecretManager();
  await secretManager.putCiphertext(TENANT_A, "CAC_VAULT_EXAMPLE", "CAC_VAULT_EXAMPLE", Buffer.alloc(32, 1));
  return makeTestHarness({
    dataDirPrefix: "cac-contract805-",
    tenantId: OWNER_TENANT,
    tenantA: TENANT_A,
    tenantB: TENANT_B,
    mcpToken: MCP_LEGACY,
    // CAC-96: the artifact fetch routes verify gateway assertions
    // transported by the MCP service credential above.
    assertionKeyring: { current: { kid: "k1", secret: TEST_ASSERTION_SECRET } },
    secretManager,
    // ENC-808: tenant GitHub installation registration verifies
    // against this fake (installation 555 rigged in the helper).
    vaultEnv: { [GITHUB_APP_KEY_SECRET]: appKeyPem },
    github: {
      appId: "123456",
      installationId: "987",
      apiUrl: "https://github.fake",
      fetchFn: fakeGitHubApi([]),
    },
  });
}

const cleanup = cleanupTestHarness;

function seedEvent(h: Harness, tenantId: string, sessionId: string, seq: number, type: EventType, at: string, payload: Record<string, unknown>): void {
  h.daemon.store.appendEvent({ tenant_id: tenantId, session_id: sessionId, seq, type, ts: at, payload });
}

function seedTenant(h: Harness): void {
  const daemon = h.daemon;
  // Tenant A run session with one of each folded collection populated.
  daemon.store.registerSession({
    tenant_id: TENANT_A,
    session_id: "sess-a",
    environment: "contract-env",
    project: "alpha",
    provider: "local",
    provider_ref: null,
    workdir: "/tmp/sess-a",
    kind: "run",
  });
  seedEvent(h, TENANT_A, "sess-a", 1, "session.created", ts(1), { environment: "contract-env", project: "alpha", provider: "local", kind: "run" });
  seedEvent(h, TENANT_A, "sess-a", 2, "todos.updated", ts(2), { todos: [{ text: "step one", status: "done" }, { text: "step two", status: "pending" }] });
  seedEvent(h, TENANT_A, "sess-a", 3, "message.posted", ts(3), { text: "hello from fixture" });
  seedEvent(h, TENANT_A, "sess-a", 4, "tool_call.started", ts(4), { call_id: "call-1", tool: "session.read", target: "README.md" });
  seedEvent(h, TENANT_A, "sess-a", 5, "tool_call.finished", ts(5), { call_id: "call-1", duration_ms: 42, exit_status: 0 });
  seedEvent(h, TENANT_A, "sess-a", 6, "process.started", ts(6), { process_id: "proc-1", command: "npm test", pid: 4242 });
  seedEvent(h, TENANT_A, "sess-a", 7, "process.exited", ts(7), { process_id: "proc-1", exit_code: 0 });
  seedEvent(h, TENANT_A, "sess-a", 8, "intent.note_left", ts(8), { text: "seeded note" });
  // CAC-95: one assembled (single-part) artifact so the fixture
  // pins the exact materialized element keys.
  seedEvent(h, TENANT_A, "sess-a", 9, "session.artifact_captured", ts(9), {
    artifact_id: "example-artifact-id",
    filename: "report.txt",
    mime: "text/plain",
    size: 6,
    sha256: "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03",
    part_index: 0,
    part_count: 1,
    content_base64: "aGVsbG8K",
  });

  // Tenant B session, for cross-tenant 404 checks.
  daemon.store.registerSession({
    tenant_id: TENANT_B,
    session_id: "sess-b",
    environment: "default",
    project: "beta",
    provider: "local",
    provider_ref: null,
    workdir: "/tmp/sess-b",
    kind: "run",
  });
  seedEvent(h, TENANT_B, "sess-b", 1, "session.created", ts(1), { environment: "default", project: "beta", provider: "local", kind: "run" });

  // Two tenant-A environments pending approval, each on a setup session.
  for (const [name, setupId] of [["contract-env", "setup-a"], ["reject-env", "setup-r"]] as const) {
    daemon.store.upsertEnvironment(TENANT_A, name, "local");
    daemon.store.registerSession({
      tenant_id: TENANT_A,
      session_id: setupId,
      environment: name,
      project: "p",
      provider: "local",
      provider_ref: null,
      workdir: `/tmp/${setupId}`,
      kind: "setup",
    });
    seedEvent(h, TENANT_A, setupId, 1, "session.created", ts(1), { environment: name, project: "p", provider: "local", kind: "setup" });
    seedEvent(h, TENANT_A, setupId, 2, "env.setup_started", ts(2), { environment: name });
    seedEvent(h, TENANT_A, setupId, 3, "env.script_updated", ts(3), { environment: name, script: SCRIPT, script_revision: 1, script_sha256: SCRIPT_SHA });
    seedEvent(h, TENANT_A, setupId, 4, "env.approval_requested", ts(4), { environment: name, script_revision: 1, script_sha256: SCRIPT_SHA });
  }
}

interface CallResult {
  status: number;
  text: string;
  body: any;
  headers: Headers;
}

/** CAC-96 gateway call: service credential plus a fresh assertion. */
function gatewayHeaders(tenant: string): Record<string, string> {
  return {
    authorization: `Bearer ${MCP_LEGACY}`,
    [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: tenant }),
  };
}

async function call(h: Harness, method: string, path: string, opts: { headers?: Record<string, string>; body?: unknown } = {}): Promise<CallResult> {
  const res = await fetch(h.base + path, {
    method,
    headers: opts.headers,
    body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, text, body, headers: res.headers };
}

test("management contract805: documented GETs match the fixture; account carries version 1", { timeout: 120_000 }, async () => {
  const fixture = loadFixture();
  const h = await makeHarness();
  try {
    seedTenant(h);
    const json = { ...h.asA, "content-type": "application/json" };

    // (d) /api/account carries managementApiVersion 1 for tenant and operator.
    const account = await call(h, "GET", "/api/account", { headers: h.asA });
    assert.equal(account.status, 200);
    assert.deepEqual(account.body, { tenantId: TENANT_A, kind: "tenant", entitlement: "entitled", managementApiVersion: 1 });
    assertStructural(fixture["GET /api/account"], account.body, "GET /api/account");
    const accountOwner = await call(h, "GET", "/api/account", { headers: h.asOwner });
    assert.equal(accountOwner.status, 200);
    assert.deepEqual(accountOwner.body, { tenantId: OWNER_TENANT, kind: "operator", entitlement: "operator", managementApiVersion: 1 });

    // (a) Documented GETs: documented status + structural fixture match.
    const sessions = await call(h, "GET", "/api/sessions", { headers: h.asA });
    assert.equal(sessions.status, 200);
    assertStructural(fixture["GET /api/sessions"], sessions.body, "GET /api/sessions");
    assert.ok(Array.isArray(sessions.body), "unpaged sessions stay a bare array (ENC-1010)");

    // ENC-1010 paged form: envelope shape plus exact totals/facets
    // over the seeded tenant-A set (sess-a running, two running
    // setup sessions; contract-env x2, reject-env x1).
    const pagedSessions = await call(h, "GET", "/api/sessions?limit=2&offset=0", { headers: h.asA });
    assert.equal(pagedSessions.status, 200);
    assertStructural(fixture["GET /api/sessions (paged)"], pagedSessions.body, "GET /api/sessions (paged)");
    assert.equal(pagedSessions.body.sessions.length, 2);
    assert.equal(pagedSessions.body.total, 3);
    assert.equal(pagedSessions.body.limit, 2);
    assert.equal(pagedSessions.body.offset, 0);
    assert.equal(pagedSessions.body.session_total, 3);
    assert.equal(pagedSessions.body.running_total, 3);
    assert.equal(pagedSessions.body.archivable_total, 0);
    assert.deepEqual(pagedSessions.body.facets, {
      status: { active: 3, waiting: 0, completing: 0, done: 0, failed: 0, stopped: 0 },
      environments: { "contract-env": 2, "reject-env": 1 },
      archived: 0,
    });
    const pagedSessionsPage2 = await call(h, "GET", "/api/sessions?limit=2&offset=2", { headers: h.asA });
    assert.equal(pagedSessionsPage2.status, 200);
    assert.equal(pagedSessionsPage2.body.sessions.length, 1);
    assert.equal(pagedSessionsPage2.body.total, 3);

    // Bulk archive with nothing finished answers the documented shape.
    const bulkArchive = await call(h, "POST", "/api/sessions/archive-finished", { headers: h.asA });
    assert.equal(bulkArchive.status, 201);
    assert.deepEqual(bulkArchive.body, { ok: true, archived: 0 });
    assertStructural(fixture["POST /api/sessions/archive-finished"], bulkArchive.body, "POST /api/sessions/archive-finished");

    // ENC-1010 wake paged form (wake token, operator tenant): seed
    // one delivered and one pending record, then read both scopes.
    h.daemon.store.insertWakeRecord({
      tenant_id: OWNER_TENANT,
      session_id: "sess-a",
      condition: "session.completed",
      event_seq: 901,
      detail: {},
      created_at: ts(901),
    });
    h.daemon.store.insertWakeRecord({
      tenant_id: OWNER_TENANT,
      session_id: "sess-a",
      condition: "session.waiting",
      event_seq: 902,
      detail: {},
      created_at: ts(902),
    });
    const deliveredRec = h.daemon.store.getWakeRecordByEvent(OWNER_TENANT, "sess-a", 901);
    assert.ok(deliveredRec);
    assert.equal(h.daemon.store.markWakeDelivered(OWNER_TENANT, deliveredRec.id), true);
    const wakeLegacy = await call(h, "GET", "/api/wake", { headers: h.asWake });
    assert.equal(wakeLegacy.status, 200);
    assert.ok(Array.isArray(wakeLegacy.body), "unpaged wake stays the legacy pending bare array");
    assert.equal(wakeLegacy.body.length, 1);
    assert.equal(wakeLegacy.body[0].event_seq, 902);
    const wakePending = await call(h, "GET", "/api/wake?scope=pending&limit=50&offset=0", { headers: h.asWake });
    assert.equal(wakePending.status, 200);
    assertStructural(fixture["GET /api/wake (paged)"], wakePending.body, "GET /api/wake (paged)");
    assert.equal(wakePending.body.total, 1);
    assert.equal(wakePending.body.pending_total, 1);
    assert.equal(wakePending.body.delivered_total, 1);
    assert.equal(wakePending.body.scope, "pending");
    const wakeAll = await call(h, "GET", "/api/wake?scope=all&limit=50&offset=0", { headers: h.asWake });
    assert.equal(wakeAll.status, 200);
    assert.deepEqual(wakeAll.body.records.map((r: any) => r.event_seq), [902, 901], "all scope reads pending group first");
    assert.equal(wakeAll.body.total, 2);

    const detail = await call(h, "GET", "/api/sessions/sess-a", { headers: h.asA });
    assert.equal(detail.status, 200);
    assertStructural(fixture["GET /api/sessions/:id"], detail.body, "GET /api/sessions/:id");

    // ENC-1066: a seeded session with no reachable workspace fails
    // closed. The success fixture documents the live-session shape.
    const workingDiffMissing = await call(h, "GET", "/api/sessions/sess-a/working-diff", { headers: h.asA });
    assert.equal(workingDiffMissing.status, 409);
    assert.deepEqual(workingDiffMissing.body, { error: "session has no git baseline" });
    const workingDiffUnknown = await call(h, "GET", "/api/sessions/nope-working-diff/working-diff", { headers: h.asA });
    assert.equal(workingDiffUnknown.status, 404);
    assert.deepEqual(workingDiffUnknown.body, { error: "unknown session" });
    const workingDiffOther = await call(h, "GET", "/api/sessions/sess-b/working-diff", { headers: h.asA });
    assert.equal(workingDiffOther.status, 404);
    assert.equal(workingDiffOther.text, workingDiffUnknown.text, "cross-tenant working-diff 404 matches unknown id");

    // CAC-96: artifact list + download ride the gateway assertion
    // domain. The seeded single-part custody (sess-a seq 9) is
    // assembler-complete, so list matches the fixture exactly and
    // download returns the recorded bytes under the recorded hash.
    const artifactList = await call(h, "GET", "/api/sessions/sess-a/artifacts", { headers: gatewayHeaders(TENANT_A) });
    assert.equal(artifactList.status, 200);
    assertStructural(fixture["GET /api/sessions/:id/artifacts"], artifactList.body, "GET /api/sessions/:id/artifacts");
    const artifactListBody = artifactList.body as { artifacts: { artifact_id: string; sha256: string }[] };
    assert.equal(artifactListBody.artifacts[0].artifact_id, "example-artifact-id");
    const artifactDownload = await call(h, "GET", "/api/sessions/sess-a/artifacts/example-artifact-id", { headers: gatewayHeaders(TENANT_A) });
    assert.equal(artifactDownload.status, 200);
    assert.equal(artifactDownload.text, "hello\n");
    assert.equal(sha256Hex(artifactDownload.text), artifactListBody.artifacts[0].sha256);
    assert.equal(artifactDownload.headers.get("content-disposition"), 'attachment; filename="report.txt"');
    assert.equal(artifactDownload.headers.get("content-type"), "text/plain");
    const artifactListOther = await call(h, "GET", "/api/sessions/sess-a/artifacts", { headers: gatewayHeaders(TENANT_B) });
    const artifactListUnknown = await call(h, "GET", "/api/sessions/nope-artifacts/artifacts", { headers: gatewayHeaders(TENANT_A) });
    assert.equal(artifactListOther.status, 404);
    assert.equal(artifactListOther.text, artifactListUnknown.text, "cross-tenant artifact list 404 matches unknown session");
    const artifactNoAssertion = await call(h, "GET", "/api/sessions/sess-a/artifacts", { headers: { authorization: `Bearer ${MCP_LEGACY}` } });
    assert.equal(artifactNoAssertion.status, 401);
    assert.deepEqual(artifactNoAssertion.body, { error: "assertion_required" });

    const pullListUnbound = await call(h, "GET", "/api/sessions/sess-a/pull-requests", { headers: h.asA });
    assert.equal(pullListUnbound.status, 409);
    assert.deepEqual(pullListUnbound.body, { error: "session has no bound repository" });
    const pullListUnknown = await call(h, "GET", "/api/sessions/nope-pull-requests/pull-requests", { headers: h.asA });
    const pullListOther = await call(h, "GET", "/api/sessions/sess-b/pull-requests", { headers: h.asA });
    assert.equal(pullListUnknown.status, 404);
    assert.equal(pullListOther.status, 404);
    assert.equal(pullListOther.text, pullListUnknown.text, "cross-tenant pull-requests 404 matches unknown id");
    const pullDetailUnbound = await call(h, "GET", "/api/sessions/sess-a/pull-requests/12", { headers: h.asA });
    assert.equal(pullDetailUnbound.status, 409);
    assert.deepEqual(pullDetailUnbound.body, { error: "session has no bound repository" });
    const pullDetailUnknown = await call(h, "GET", "/api/sessions/nope-pull-requests/pull-requests/12", { headers: h.asA });
    const pullDetailOther = await call(h, "GET", "/api/sessions/sess-b/pull-requests/12", { headers: h.asA });
    assert.equal(pullDetailUnknown.status, 404);
    assert.equal(pullDetailOther.text, pullDetailUnknown.text, "cross-tenant pull-request detail 404 matches unknown id");
    const pullMergeUnbound = await call(h, "POST", "/api/sessions/sess-a/pull-requests/12/merge", { headers: json, body: {} });
    assert.equal(pullMergeUnbound.status, 409);
    assert.deepEqual(pullMergeUnbound.body, { error: "session has no bound repository" });

    // Events: fixture lists exactly the seeded events, matched per index
    // because payload key sets legitimately vary by event type.
    const events = await call(h, "GET", "/api/sessions/sess-a/events", { headers: h.asA });
    assert.equal(events.status, 200);
    const fixtureEvents = fixture["GET /api/sessions/:id/events"] as { session_id: string; events: unknown[] };
    assert.deepEqual(Object.keys(events.body).sort(), ["events", "session_id"]);
    assert.equal(events.body.events.length, fixtureEvents.events.length, "GET /api/sessions/:id/events: event count");
    events.body.events.forEach((live: unknown, i: number) => {
      assertStructural(fixtureEvents.events[i], live, `GET /api/sessions/:id/events.events[${i}]`);
    });

    const envList = await call(h, "GET", "/api/environments", { headers: h.asA });
    assert.equal(envList.status, 200);
    assertStructural(fixture["GET /api/environments"], envList.body, "GET /api/environments");

    const envDetail = await call(h, "GET", "/api/environments/contract-env", { headers: h.asA });
    assert.equal(envDetail.status, 200);
    assertStructural(fixture["GET /api/environments/:name"], envDetail.body, "GET /api/environments/:name");

    // ENC-807 tenant vault (additive v1): own catalog, ciphertext
    // upload, and unlock carry the documented shapes.
    const vaultNames = await call(h, "GET", "/api/vault/secrets", { headers: h.asA });
    assert.equal(vaultNames.status, 200);
    assertStructural(fixture["GET /api/vault/secrets"], vaultNames.body, "GET /api/vault/secrets");

    const vaultUpload = await call(h, "POST", "/api/vault/secrets/CAC_VAULT_EXAMPLE/ciphertext", {
      headers: json,
      body: { ciphertext_b64: Buffer.alloc(32, 1).toString("base64") },
    });
    assert.equal(vaultUpload.status, 201);
    assertStructural(fixture["POST /api/vault/secrets/:name/ciphertext"], vaultUpload.body, "POST ciphertext");

    const vaultUnlock = await call(h, "POST", "/api/vault/unlock", {
      headers: json,
      body: { dek_b64: Buffer.alloc(32, 2).toString("base64") },
    });
    assert.equal(vaultUnlock.status, 200);
    assertStructural(fixture["POST /api/vault/unlock"], vaultUnlock.body, "POST unlock");

    // ENC-808 tenant GitHub installation (additive v1): register,
    // read back, unregister carry the documented shapes.
    const ghBefore = await call(h, "GET", "/api/account/github-installation", { headers: h.asA });
    assert.equal(ghBefore.status, 200);
    assert.deepEqual(ghBefore.body, { installationId: null, accountLogin: null, accountId: null, registeredAt: null, repositories: [], connected: false });

    const ghRegister = await call(h, "POST", "/api/account/github-installation", {
      headers: json,
      body: { installationId: "555" },
    });
    assert.equal(ghRegister.status, 201);
    assertStructural(fixture["POST /api/account/github-installation"], ghRegister.body, "POST github-installation");
    assert.equal(ghRegister.body.installationId, "555");
    assert.equal(ghRegister.body.accountLogin, "tenant-a-org");
    assert.equal(ghRegister.body.accountId, "777");

    const ghGet = await call(h, "GET", "/api/account/github-installation", { headers: h.asA });
    assert.equal(ghGet.status, 200);
    assertStructural(fixture["GET /api/account/github-installation"], ghGet.body, "GET github-installation");
    assert.deepEqual(ghGet.body, ghRegister.body);

    const ghUnregister = await call(h, "POST", "/api/account/github-installation/unregister", { headers: h.asA });
    assert.equal(ghUnregister.status, 200);
    assertStructural(fixture["POST /api/account/github-installation/unregister"], ghUnregister.body, "POST github unregister");

    const tokensEmpty = await call(h, "GET", "/api/mcp-tokens", { headers: h.asA });
    assert.equal(tokensEmpty.status, 200);
    assert.deepEqual(tokensEmpty.body, { tokens: [] });

    // SSE: documented 200 text/event-stream opening frame.
    const controller = new AbortController();
    const sse = await fetch(h.base + "/api/events", { headers: h.asA, signal: controller.signal });
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = sse.body!.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /^: connected/);
    controller.abort();
    await reader.cancel().catch(() => undefined);

    // (b) Documented POST actions return documented statuses and shapes.
    const mint = await call(h, "POST", "/api/mcp-tokens", { headers: json, body: { label: "laptop harness" } });
    assert.equal(mint.status, 201);
    assertStructural(fixture["POST /api/mcp-tokens"], mint.body, "POST /api/mcp-tokens");
    assert.match(mint.body.token, /^cac_mcp_/);

    const tokens = await call(h, "GET", "/api/mcp-tokens", { headers: h.asA });
    assert.equal(tokens.status, 200);
    assertStructural(fixture["GET /api/mcp-tokens"], tokens.body, "GET /api/mcp-tokens");

    const note = await call(h, "POST", "/api/sessions/sess-a/notes", { headers: json, body: { text: "contract note" } });
    assert.equal(note.status, 201);
    assertStructural(fixture["POST /api/sessions/:id/notes"], note.body, "POST /api/sessions/:id/notes");

    // CAC-96 ack: appends session.artifact_acked (201, documented
    // shape), then the artifact leaves custody everywhere.
    const artifactAck = await call(h, "POST", "/api/sessions/sess-a/artifacts/example-artifact-id/ack", { headers: gatewayHeaders(TENANT_A) });
    assert.equal(artifactAck.status, 201);
    assertStructural(fixture["POST /api/sessions/:id/artifacts/:artifactId/ack"], artifactAck.body, "POST artifact ack");
    assert.equal((artifactAck.body as { type: string }).type, "session.artifact_acked");
    const artifactListAfterAck = await call(h, "GET", "/api/sessions/sess-a/artifacts", { headers: gatewayHeaders(TENANT_A) });
    assert.equal(artifactListAfterAck.status, 200);
    assert.deepEqual(artifactListAfterAck.body, { session_id: "sess-a", artifacts: [] });
    const artifactDownloadAfterAck = await call(h, "GET", "/api/sessions/sess-a/artifacts/example-artifact-id", { headers: gatewayHeaders(TENANT_A) });
    assert.equal(artifactDownloadAfterAck.status, 404);
    assert.equal(artifactDownloadAfterAck.text, artifactListUnknown.text, "acked download matches the shared 404");

    const stop = await call(h, "POST", "/api/sessions/sess-a/stop", { headers: h.asA });
    assert.equal(stop.status, 200);
    assertStructural(fixture["POST /api/sessions/:id/stop"], stop.body, "POST /api/sessions/:id/stop");

    const archive = await call(h, "POST", "/api/sessions/sess-a/archive", { headers: h.asA });
    assert.equal(archive.status, 201);
    assertStructural(fixture["POST /api/sessions/:id/archive"], archive.body, "POST /api/sessions/:id/archive");

    const unarchive = await call(h, "POST", "/api/sessions/sess-a/unarchive", { headers: h.asA });
    assert.equal(unarchive.status, 201);
    assertStructural(fixture["POST /api/sessions/:id/unarchive"], unarchive.body, "POST /api/sessions/:id/unarchive");

    const approve = await call(h, "POST", "/api/environments/contract-env/approve", {
      headers: json,
      body: { script_revision: 1, script_sha256: SCRIPT_SHA },
    });
    assert.equal(approve.status, 201);
    assertStructural(fixture["POST /api/environments/:name/approve"], approve.body, "POST approve");

    const reject = await call(h, "POST", "/api/environments/reject-env/reject", {
      headers: json,
      body: { script_revision: 1, script_sha256: SCRIPT_SHA },
    });
    assert.equal(reject.status, 201);
    assertStructural(fixture["POST /api/environments/:name/reject"], reject.body, "POST reject");

    const publish = await call(h, "POST", "/api/environments/contract-env/publish", {
      headers: json,
      body: { script_revision: 1, script_sha256: SCRIPT_SHA },
    });
    assert.equal(publish.status, 202);
    assertStructural(fixture["POST /api/environments/:name/publish"], publish.body, "POST publish");

    const envArchive = await call(h, "POST", "/api/environments/reject-env/archive", { headers: h.asA });
    assert.equal(envArchive.status, 201);
    assertStructural(fixture["POST /api/environments/:name/archive"], envArchive.body, "POST env archive");

    const envUnarchive = await call(h, "POST", "/api/environments/reject-env/unarchive", { headers: h.asA });
    assert.equal(envUnarchive.status, 201);
    assertStructural(fixture["POST /api/environments/:name/unarchive"], envUnarchive.body, "POST env unarchive");

    const revoke = await call(h, "POST", `/api/mcp-tokens/${mint.body.id}/revoke`, { headers: h.asA });
    assert.equal(revoke.status, 200);
    assertStructural(fixture["POST /api/mcp-tokens/:id/revoke"], revoke.body, "POST revoke");

    // (c) Errors are always {error: string} with documented statuses.
    // 400: bad token label.
    const badLabel = await call(h, "POST", "/api/mcp-tokens", { headers: json, body: { label: "" } });
    assert.equal(badLabel.status, 400);
    assertErrorShape(badLabel.body, "bad label");

    // 401: no auth, MCP token as Bearer, wake token as Bearer.
    const mint2 = await call(h, "POST", "/api/mcp-tokens", { headers: json, body: { label: "second" } });
    assert.equal(mint2.status, 201);
    for (const [label, headers] of [
      ["no auth", undefined],
      ["mcp token as bearer", { authorization: `Bearer ${mint2.body.token}` }],
      ["wake token as bearer", h.asWake],
    ] as const) {
      const res = await call(h, "GET", "/api/sessions", { headers });
      assert.equal(res.status, 401, `${label} -> 401`);
      assertErrorShape(res.body, label);
    }

    // 404: another tenant's session is byte-identical to a made-up id.
    const otherTenant = await call(h, "GET", "/api/sessions/sess-b", { headers: h.asA });
    const madeUp = await call(h, "GET", "/api/sessions/nope-404-contract", { headers: h.asA });
    assert.equal(otherTenant.status, 404);
    assert.equal(madeUp.status, 404);
    assert.equal(otherTenant.text, madeUp.text, "cross-tenant 404 is byte-identical to unknown id");
    assertErrorShape(otherTenant.body, "other tenant session");

    // 404: tenant /api/system. Usage (ENC-810, additive v1): own-tenant
    // totals; the sess-a stop above settled one local record.
    const system = await call(h, "GET", "/api/system", { headers: h.asA });
    const unknownRoute = await call(h, "GET", "/api/definitely-not-a-route-805", { headers: h.asA });
    assert.equal(system.status, 404);
    assert.equal(system.text, unknownRoute.text, "tenant system answer matches unknown route");
    const usage = await call(h, "GET", "/api/usage", { headers: h.asA });
    assert.equal(usage.status, 200);
    assertStructural(fixture["GET /api/usage"], usage.body, "GET /api/usage");
    assert.equal(usage.body.tenantId, TENANT_A);
    assert.equal(usage.body.totals.sessions, 1);
    // totals.minutes (legacy v1) rides alongside activeMinutes: the
    // structural fixture check above pins its presence; the typed
    // value assert lives in metering.test.ts.

    // Operator reconciler status (ENC-999 zombie fields additive):
    // fixture and doc carry the full key set including
    // recent_zombie_reaps; live rings are empty in this harness.
    const reconciler = await call(h, "GET", "/api/admin/reconciler", { headers: h.asOwner });
    assert.equal(reconciler.status, 200);
    assertStructural(fixture["GET /api/admin/reconciler"], reconciler.body, "GET /api/admin/reconciler");

    // 405: session creation through this API has no surface.
    const createAttempt = await call(h, "POST", "/api/sessions", { headers: json, body: { environment: "default" } });
    assert.equal(createAttempt.status, 405);
    assertErrorShape(createAttempt.body, "POST /api/sessions");
  } finally {
    await cleanup(h);
  }
});


