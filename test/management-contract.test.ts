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
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { FirebaseIdTokenVerifier, type FirebaseJwk } from "../src/firebase-auth.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { sha256Hex } from "../src/store.js";
import type { EventType } from "../src/types.js";

const PROJECT = "enclave-497101";
const KID = "test-kid";
const OWNER_TENANT = "owner-tenant";
const PASSWORD = "owner-password-123";
const WAKE_TOKEN = "wake-machine-token-abc";
const MCP_LEGACY = "legacy-mcp-credential";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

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
  const input = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }))}.${b64url(
    JSON.stringify({
      sub,
      iss: `https://securetoken.google.com/${PROJECT}`,
      aud: PROJECT,
      exp: nowS + 3600,
      iat: nowS - 10,
    }),
  )}`;
  const signer = createSign("RSA-SHA256");
  signer.update(input, "ascii");
  return `${input}.${signer.sign(opts.key ?? privateKey).toString("base64url")}`;
}

function loadFixture(): Record<string, unknown> {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(process.cwd(), "docs", "management-api.examples.json"),
    join(here, "..", "..", "docs", "management-api.examples.json"),
    join(here, "..", "docs", "management-api.examples.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return JSON.parse(readFileSync(candidate, "utf8")) as Record<string, unknown>;
  }
  throw new Error(`management-api.examples.json not found in ${candidates.join(", ")}`);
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
 * empty vault name lists).
 */
function assertStructural(expected: unknown, actual: unknown, path = "$"): void {
  assert.equal(typeOf(actual), typeOf(expected), `${path}: expected type ${typeOf(expected)}, got ${typeOf(actual)}`);
  if (Array.isArray(expected)) {
    const actualArray = actual as unknown[];
    if (expected.length === 0) return;
    for (const element of actualArray) assertStructural(expected[0], element, `${path}[*]`);
    return;
  }
  if (expected !== null && typeof expected === "object") {
    const expectedKeys = Object.keys(expected as Record<string, unknown>).sort();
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

interface Harness {
  daemon: Daemon;
  dataDir: string;
  dash: RunningDashboard;
  base: string;
  asA: Record<string, string>;
  asB: Record<string, string>;
  asOwner: Record<string, string>;
  asWake: Record<string, string>;
}

const SCRIPT = "#!/bin/bash\necho ready\n";
const SCRIPT_SHA = sha256Hex(SCRIPT);
const ts = (seconds: number): string => new Date(Date.parse("2026-01-01T00:00:00.000Z") + seconds * 1000).toISOString();

async function makeHarness(): Promise<Harness> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-contract805-"));
  const gate = new EntitlementGate({
    client: { check: async () => "entitled" } satisfies EntitlementClient,
  });
  const daemon = new Daemon({ dataDir, tenantId: OWNER_TENANT, entitlementGate: gate });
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
    mcp: { server: new McpServer(daemon), token: MCP_LEGACY },
  });
  return {
    daemon,
    dataDir,
    dash,
    base: `http://127.0.0.1:${dash.port}`,
    asA: { authorization: `Bearer ${makeToken(TENANT_A)}` },
    asB: { authorization: `Bearer ${makeToken(TENANT_B)}` },
    asOwner: { authorization: `Bearer ${PASSWORD}` },
    asWake: { authorization: `Bearer ${WAKE_TOKEN}` },
  };
}

async function cleanup(h: Harness): Promise<void> {
  await h.dash.close();
  await h.daemon.shutdown();
  rmSync(h.dataDir, { recursive: true, force: true });
}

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
  return { status: res.status, text, body };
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

    const detail = await call(h, "GET", "/api/sessions/sess-a", { headers: h.asA });
    assert.equal(detail.status, 200);
    assertStructural(fixture["GET /api/sessions/:id"], detail.body, "GET /api/sessions/:id");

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

    // 404: tenant /api/system and the reserved /api/usage path.
    const system = await call(h, "GET", "/api/system", { headers: h.asA });
    const unknownRoute = await call(h, "GET", "/api/definitely-not-a-route-805", { headers: h.asA });
    assert.equal(system.status, 404);
    assert.equal(system.text, unknownRoute.text, "tenant system answer matches unknown route");
    const usage = await call(h, "GET", "/api/usage", { headers: h.asA });
    assert.equal(usage.status, 404);
    assert.equal(usage.text, unknownRoute.text, "v1 usage answers the standard 404");
    assertErrorShape(usage.body, "usage");

    // 405: session creation through this API has no surface.
    const createAttempt = await call(h, "POST", "/api/sessions", { headers: json, body: { environment: "default" } });
    assert.equal(createAttempt.status, 405);
    assertErrorShape(createAttempt.body, "POST /api/sessions");
  } finally {
    await cleanup(h);
  }
});


