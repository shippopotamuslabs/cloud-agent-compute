// ENC-801: per-request tenant threading. The tenant for every operation
// comes from the authenticated Principal, never from daemon config and
// never from request arguments. Two tenants (A/B) plus the owner
// break-glass tenant run side by side with same-named environments and
// sessions; cross-tenant access must look exactly like nonexistence.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { hashPassword } from "../src/password.js";
import { FirebaseIdTokenVerifier, type FirebaseJwk } from "../src/firebase-auth.js";
import { ownerBreakglassPrincipal, type Principal } from "../src/principal.js";
import {
  EntitlementDeniedError,
  EntitlementGate,
  type EntitlementClient,
  type EntitlementResult,
} from "../src/entitlement.js";
import { VaultAuthError, hashVaultToken, newVaultToken } from "../src/vault.js";
import type { SessionEvent } from "../src/types.js";

const PROJECT = "enclave-497101";
const KID = "test-kid";
const OWNER_TENANT = "owner-tenant";
const PASSWORD = "owner-password-123";
const WAKE_TOKEN = "wake-machine-token-abc";
const MCP_TOKEN = "test-mcp-credential";

const A: Principal = { kind: "tenant", tenantId: "tenant-a", uid: "tenant-a" };
const B: Principal = { kind: "tenant", tenantId: "tenant-b", uid: "tenant-b" };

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

function fakeGate(answer: EntitlementResult): EntitlementGate {
  const client: EntitlementClient = { check: async () => answer };
  return new EntitlementGate({ client });
}

function toolResult(result: Record<string, unknown>): { text: string; isError: boolean; json: any } {
  const text = String((result.content as any[])?.[0]?.text ?? "");
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* plain-text result */
  }
  return { text, isError: result.isError === true, json };
}

function seedEvent(tenantId: string, sessionId: string, seq: number, type: string, payload: Record<string, unknown>): SessionEvent {
  return {
    tenant_id: tenantId,
    session_id: sessionId,
    seq,
    type: type as SessionEvent["type"],
    ts: new Date().toISOString(),
    payload,
  };
}

function seedSession(daemon: Daemon, tenantId: string, sessionId: string, environment: string): void {
  daemon.store.registerSession({
    tenant_id: tenantId,
    session_id: sessionId,
    environment,
    project: `proj-${sessionId.slice(0, 8)}`,
    provider: "local",
    provider_ref: null,
    workdir: `/tmp/${sessionId}`,
    kind: "run",
  });
  daemon.store.appendEvent(
    seedEvent(tenantId, sessionId, 1, "session.created", {
      environment,
      project: `proj-${sessionId.slice(0, 8)}`,
      provider: "local",
      kind: "run",
    }),
  );
}

function makeDaemon(extra: { gate?: EntitlementResult } = {}): { daemon: Daemon; dataDir: string; owner: Principal } {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-tenant801-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: OWNER_TENANT,
    entitlementGate: fakeGate(extra.gate ?? "entitled"),
  });
  daemon.start();
  return { daemon, dataDir, owner: ownerBreakglassPrincipal(daemon.tenantId) };
}

async function cleanup(daemon: Daemon, dataDir: string, dash?: RunningDashboard | null): Promise<void> {
  if (dash) await dash.close();
  await daemon.shutdown();
  rmSync(dataDir, { recursive: true, force: true });
}

test("tenant threading MCP: principals scope sessions, envs, wakes, and vault", { timeout: 120_000 }, async () => {
  const { daemon, dataDir, owner } = makeDaemon();
  const mcp = new McpServer(daemon);
  try {
    const createdA = toolResult(await mcp.callTool("session.create", { project: "alpha" }, A));
    assert.equal(createdA.isError, false, createdA.text);
    const sidA = createdA.json.session_id as string;
    const createdB = toolResult(await mcp.callTool("session.create", { project: "beta" }, B));
    assert.equal(createdB.isError, false, createdB.text);
    const sidB = createdB.json.session_id as string;
    assert.notEqual(sidA, sidB);

    // Lists are tenant-scoped.
    const listA = toolResult(await mcp.callTool("session.list", {}, A)).json as any[];
    assert.deepEqual(listA.map((s) => s.session_id), [sidA]);
    const listB = toolResult(await mcp.callTool("session.list", {}, B)).json as any[];
    assert.deepEqual(listB.map((s) => s.session_id), [sidB]);
    const listOwner = toolResult(await mcp.callTool("session.list", {}, owner)).json as any[];
    assert.deepEqual(listOwner, []);

    // Cross-tenant exec/state/waiting/stop fail exactly like unknown ids.
    const fakeId = randomUUID();
    const execCross = toolResult(await mcp.callTool("session.exec", { session_id: sidA, command: "true" }, B));
    assert.equal(execCross.isError, true);
    assert.equal(execCross.text, `no live session ${sidA} (unknown, or stopped)`);
    const execFake = toolResult(await mcp.callTool("session.exec", { session_id: fakeId, command: "true" }, B));
    assert.equal(execFake.text, `no live session ${fakeId} (unknown, or stopped)`);

    const stateCross = toolResult(await mcp.callTool("session.get_state", { session_id: sidA }, B));
    assert.equal(stateCross.isError, true);
    assert.equal(stateCross.text, `unknown session ${sidA}`);
    const stateFake = toolResult(await mcp.callTool("session.get_state", { session_id: fakeId }, B));
    assert.equal(stateFake.text, `unknown session ${fakeId}`);
    assert.ok(toolResult(await mcp.callTool("session.get_state", { session_id: sidA }, A)).json);

    const waitCross = toolResult(await mcp.callTool("session.set_waiting", { session_id: sidA, question: "blocked?" }, B));
    assert.equal(waitCross.isError, true);
    assert.equal(waitCross.text, `no live session ${sidA} (unknown, or stopped)`);
    const waitOk = toolResult(await mcp.callTool("session.set_waiting", { session_id: sidA, question: "blocked on A" }, A));
    assert.equal(waitOk.isError, false, waitOk.text);

    const stopCross = toolResult(await mcp.callTool("session.stop", { session_id: sidA }, B));
    assert.equal(stopCross.isError, true);
    assert.equal(stopCross.text, `no live session ${sidA}`);
    // The victim session is untouched by the cross-tenant stop attempt.
    assert.equal(toolResult(await mcp.callTool("session.get_state", { session_id: sidA }, A)).json.status, "waiting");

    // Wake records land under the acting tenant only.
    const completeOk = toolResult(await mcp.callTool("session.complete", { session_id: sidA, summary: "done A" }, A));
    assert.equal(completeOk.isError, false, completeOk.text);
    const wakesA = daemon.listPendingWakes(A);
    assert.ok(wakesA.length >= 2, `expected A wakes, got ${wakesA.length}`);
    assert.ok(wakesA.every((w) => w.session_id === sidA));
    assert.deepEqual(daemon.listPendingWakes(B), []);
    assert.deepEqual(daemon.listPendingWakes(owner), []);

    // Same-named environments under two tenants stay independent.
    const setupA = toolResult(await mcp.callTool("env.setup_start", { environment: "shared-env" }, A));
    assert.equal(setupA.isError, false, setupA.text);
    const setupB = toolResult(await mcp.callTool("env.setup_start", { environment: "shared-env" }, B));
    assert.equal(setupB.isError, false, setupB.text);
    const setupSidA = setupA.json.session_id as string;
    const setupSidB = setupB.json.session_id as string;
    assert.notEqual(setupSidA, setupSidB);

    const envsA = toolResult(await mcp.callTool("env.list", {}, A)).json as any[];
    assert.deepEqual(envsA.map((e) => e.name).sort(), ["default", "shared-env"]);
    assert.equal(envsA.find((e) => e.name === "shared-env").setup_session_id, setupSidA);
    const envsB = toolResult(await mcp.callTool("env.list", {}, B)).json as any[];
    assert.equal(envsB.find((e) => e.name === "shared-env").setup_session_id, setupSidB);

    const envGetA = toolResult(await mcp.callTool("env.get", { environment: "shared-env" }, A));
    assert.equal(envGetA.isError, false);
    assert.equal(envGetA.json.setup_session_id, setupSidA);

    // An env-tool call against the other tenant's setup session is the
    // same error as an unknown session.
    const scriptCross = toolResult(
      await mcp.callTool("env.set_script", { session_id: setupSidA, script: "echo hi\n" }, B),
    );
    assert.equal(scriptCross.isError, true);
    assert.equal(scriptCross.text, `no live session ${setupSidA} (unknown, or stopped)`);

    // Vault: A's credential presented under B's principal fails exactly
    // like an invalid credential; under A it works.
    const bootstrapToken = newVaultToken();
    daemon.store.putVaultBootstrap({
      tenant_id: "tenant-a",
      session_id: sidA,
      environment: "default",
      bootstrap_hash: hashVaultToken(bootstrapToken),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    await assert.rejects(
      daemon.exchangeVaultBootstrap(sidA, bootstrapToken, B),
      (err: unknown) => err instanceof VaultAuthError,
    );
    const exchanged = await daemon.exchangeVaultBootstrap(sidA, bootstrapToken, A);
    assert.equal(exchanged.session_id, sidA);
    await assert.rejects(
      daemon.pullVaultSecrets(exchanged.credential, B),
      (err: unknown) => err instanceof VaultAuthError && err.message === "session credential is invalid or revoked",
    );
    const pulled = await daemon.pullVaultSecrets(exchanged.credential, A);
    assert.equal(pulled.session_id, sidA);
    assert.deepEqual(pulled.secrets, {});

    await daemon.stopSession(sidA, A);
    await daemon.stopSession(sidB, B);
    await daemon.stopSession(setupSidA, A);
    await daemon.stopSession(setupSidB, B);
  } finally {
    await cleanup(daemon, dataDir);
  }
});

test("tenant threading MCP HTTP: bearer acts as owner break-glass tenant only", { timeout: 120_000 }, async () => {
  const { daemon, dataDir, owner } = makeDaemon();
  let dash: RunningDashboard | null = null;
  try {
    const sidA = (await daemon.createSession({ principal: A, project: "http-a" })).session_id;
    const sidOwner = (await daemon.createSession({ principal: owner, project: "http-owner" })).session_id;
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      port: 0,
      mcp: { server: new McpServer(daemon), token: MCP_TOKEN },
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const res = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_TOKEN}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "session.list", arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    const listed = JSON.parse(body.result.content[0].text) as any[];
    assert.deepEqual(
      listed.map((s) => s.session_id),
      [sidOwner],
      "MCP bearer sees the owner tenant only, never tenant A rows",
    );
    // A tenant session id over the bearer transport is unknown, as before.
    const cross = toolResult(
      await new McpServer(daemon).callTool("session.get_state", { session_id: sidA }, owner),
    );
    assert.equal(cross.text, `unknown session ${sidA}`);
    await daemon.stopSession(sidA, A);
    await daemon.stopSession(sidOwner, owner);
  } finally {
    await cleanup(daemon, dataDir, dash);
  }
});

test("tenant threading setup gate: tenant setup sessions are entitlement-gated, break-glass bypasses", { timeout: 120_000 }, async () => {
  const { daemon, dataDir, owner } = makeDaemon({ gate: "not-entitled" });
  try {
    await assert.rejects(
      daemon.startSetupSession({ environment: "gated-env", principal: A }),
      (err: unknown) => err instanceof EntitlementDeniedError,
    );
    assert.equal(daemon.getEnvironmentState("gated-env", A), null);
    const started = await daemon.startSetupSession({ environment: "gated-env", principal: owner });
    assert.ok(started.session_id);
    await daemon.stopSession(started.session_id, owner);
  } finally {
    await cleanup(daemon, dataDir);
  }
});

test("tenant threading WakeEngine: engines stay inside their tenant", { timeout: 120_000 }, async () => {
  const { daemon, dataDir } = makeDaemon();
  try {
    const sidA = randomUUID();
    const sidB = randomUUID();
    seedSession(daemon, "tenant-a", sidA, "default");
    seedSession(daemon, "tenant-b", sidB, "default");
    // The daemon lazily created per-tenant engines on the seed appends.
    daemon.store.appendEvent(seedEvent("tenant-b", sidB, 2, "session.completed", { summary: "B done" }));
    daemon.store.appendEvent(seedEvent("tenant-a", sidA, 2, "session.completed", { summary: "A done" }));
    const wakesA = daemon.listAllWakeRecords(A);
    const wakesB = daemon.listAllWakeRecords(B);
    assert.deepEqual(wakesA.map((w) => w.session_id), [sidA]);
    assert.deepEqual(wakesB.map((w) => w.session_id), [sidB]);
    assert.equal(wakesA[0].tenant_id, "tenant-a");
    assert.equal(wakesB[0].tenant_id, "tenant-b");
  } finally {
    await cleanup(daemon, dataDir);
  }
});

test("tenant threading dashboard: lists, objects, notes, management, wake feed, SSE, vault HTTP", { timeout: 120_000 }, async () => {
  const { daemon, dataDir, owner } = makeDaemon();
  let dash: RunningDashboard | null = null;
  const abort = new AbortController();
  try {
    // Same-named environment "shared" under all three tenants, with a
    // different session count each so the rows are distinguishable.
    const sidA1 = randomUUID();
    const sidB1 = randomUUID();
    const sidB2 = randomUUID();
    const sidO = [randomUUID(), randomUUID(), randomUUID()];
    seedSession(daemon, "tenant-a", sidA1, "shared");
    seedSession(daemon, "tenant-b", sidB1, "shared");
    seedSession(daemon, "tenant-b", sidB2, "shared");
    for (const id of sidO) seedSession(daemon, OWNER_TENANT, id, "shared");
    for (const t of ["tenant-a", "tenant-b", OWNER_TENANT]) {
      daemon.store.upsertEnvironment(t, "shared", "local");
    }
    daemon.store.upsertEnvironment("tenant-b", "b-only", "local");
    // Terminal B session (archiveable by B) and wake-triggering events.
    daemon.store.appendEvent(seedEvent("tenant-b", sidB2, 2, "session.completed", { summary: "B2 done" }));
    daemon.store.appendEvent(seedEvent("tenant-a", sidA1, 2, "session.completed", { summary: "A1 done" }));
    daemon.store.appendEvent(seedEvent(OWNER_TENANT, sidO[0], 2, "session.completed", { summary: "owner done" }));

    const verifier = new FirebaseIdTokenVerifier({
      projectId: PROJECT,
      fetchJwks: async () => ({ keys: [jwk], maxAgeSec: 3600 }),
    });
    dash = await startDashboard(daemon, {
      passwordHash: await hashPassword(PASSWORD),
      wakeToken: WAKE_TOKEN,
      port: 0,
      firebaseVerifier: verifier,
    });
    const base = `http://127.0.0.1:${dash.port}`;
    const asA = { authorization: `Bearer ${makeToken("tenant-a")}` };
    const asB = { authorization: `Bearer ${makeToken("tenant-b")}` };
    const asOwner = { authorization: `Bearer ${PASSWORD}` };
    const asWake = { authorization: `Bearer ${WAKE_TOKEN}` };

    const getJson = async (path: string, headers: Record<string, string>) => {
      const res = await fetch(base + path, { headers });
      const body: any = await res.json().catch(() => null);
      return { status: res.status, body };
    };

    // ---- lists return only the principal tenant's rows ----
    const listA = await getJson("/api/sessions", asA);
    assert.equal(listA.status, 200);
    assert.deepEqual((listA.body as any[]).map((s) => s.session_id), [sidA1]);
    const listB = await getJson("/api/sessions", asB);
    assert.deepEqual(
      (listB.body as any[]).map((s) => s.session_id).sort(),
      [sidB1, sidB2].sort(),
    );
    const listOwner = await getJson("/api/sessions", asOwner);
    assert.deepEqual(
      (listOwner.body as any[]).map((s) => s.session_id).sort(),
      [...sidO].sort(),
      "owner break-glass sees the owner tenant exactly as before",
    );

    // ---- same-named environment resolves per tenant ----
    const sharedA = await getJson("/api/environments/shared", asA);
    assert.equal(sharedA.status, 200);
    assert.equal(sharedA.body.session_count, 1);
    const sharedB = await getJson("/api/environments/shared", asB);
    assert.equal(sharedB.body.session_count, 2);
    const sharedOwner = await getJson("/api/environments/shared", asOwner);
    assert.equal(sharedOwner.status, 200);
    assert.equal(sharedOwner.body.session_count, 3, "owner sees the owner's own shared environment");

    // ---- cross-tenant single objects are nonexistent (same 404 shape) ----
    const notFound = { error: "unknown session" };
    assert.deepEqual(await getJson(`/api/sessions/${sidB1}`, asA), { status: 404, body: notFound });
    assert.deepEqual(await getJson(`/api/sessions/${sidB1}/events`, asA), { status: 404, body: notFound });
    assert.deepEqual(await getJson(`/api/sessions/${sidA1}`, asOwner), { status: 404, body: notFound });
    assert.deepEqual(await getJson("/api/environments/b-only", asA), {
      status: 404,
      body: { error: "unknown environment" },
    });

    // ---- notes: cross-tenant writes nothing under the victim ----
    const bEventsBefore = daemon.getSessionEvents(sidB1, B)!.length;
    const noteRes = await fetch(base + `/api/sessions/${sidB1}/notes`, {
      method: "POST",
      headers: { "content-type": "application/json", ...asA },
      body: JSON.stringify({ text: "intruder note" }),
    });
    assert.equal(noteRes.status, 404);
    assert.deepEqual(await noteRes.json(), { error: `unknown session ${sidB1}` });
    assert.equal(daemon.getSessionEvents(sidB1, B)!.length, bEventsBefore);

    // ---- stop/archive cross-tenant: 404 and no effect ----
    const stopRes = await fetch(base + `/api/sessions/${sidB1}/stop`, { method: "POST", headers: asA });
    assert.equal(stopRes.status, 404);
    await stopRes.text();
    assert.equal(daemon.getState(sidB1, B)!.status, "running");

    const archiveRes = await fetch(base + `/api/sessions/${sidB2}/archive`, { method: "POST", headers: asA });
    assert.equal(archiveRes.status, 404);
    await archiveRes.text();
    assert.equal(daemon.getState(sidB2, B)!.archived, false);

    // ---- environment management cross-tenant: 404 ----
    const envPost = async (suffix: string, body?: unknown) => {
      const res = await fetch(base + `/api/environments/b-only/${suffix}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...asA },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, text };
    };
    assert.equal((await envPost("archive")).status, 404);
    assert.equal(
      (await envPost("approve", { script_revision: 1, script_sha256: "a".repeat(64) })).status,
      404,
    );
    assert.equal(
      (await envPost("publish", { script_revision: 1, script_sha256: "a".repeat(64) })).status,
      404,
    );
    assert.equal((await envPost("vault-secrets/bind", { secret_name: "CAC_VAULT_X" })).status, 404);

    // ---- system section is operator-only (ENC-804): tenant reads absent ----
    const systemA = await getJson("/api/system", asA);
    assert.equal(systemA.status, 404);
    assert.deepEqual(systemA.body, { error: "not found" });
    const systemOwner = await getJson("/api/system", asOwner);
    assert.equal(systemOwner.status, 200);
    assert.equal(systemOwner.body.tenant_id, OWNER_TENANT);
    assert.equal(systemOwner.body.counts.sessions_total, 3);
    assert.equal(systemOwner.body.wakes.total, 1);

    // ---- wake feed: wake token acts as owner break-glass (unchanged);
    // tenant Firebase principals stay off this credential domain. ----
    const wakeList = await getJson("/api/wake", asWake);
    assert.equal(wakeList.status, 200);
    assert.deepEqual((wakeList.body as any[]).map((w: any) => w.session_id), [sidO[0]]);
    const wakeAId = daemon.listAllWakeRecords(A)[0].id;
    const markCross = await fetch(base + `/api/wake/${wakeAId}/delivered`, { method: "POST", headers: asWake });
    assert.equal(markCross.status, 404, "owner wake token cannot mark another tenant's wake");
    await markCross.text();
    const wakeOwnerId = daemon.listAllWakeRecords(owner)[0].id;
    const markOk = await fetch(base + `/api/wake/${wakeOwnerId}/delivered`, { method: "POST", headers: asWake });
    assert.equal(markOk.status, 200);
    await markOk.text();
    const wakeFirebase = await fetch(base + "/api/wake", { headers: asA });
    assert.equal(wakeFirebase.status, 401, "Firebase tokens never unlock the wake feed (ENC-800 domain rule)");
    await wakeFirebase.text();

    // ---- vault HTTP: tenant resolves from the credential row itself ----
    const bootToken = "boot-token-for-b-session-0123456789";
    daemon.store.putVaultBootstrap({
      tenant_id: "tenant-b",
      session_id: sidB1,
      environment: "shared",
      bootstrap_hash: hashVaultToken(bootToken),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const exchange = await fetch(base + "/api/vault/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: sidB1, bootstrap_token: bootToken }),
    });
    assert.equal(exchange.status, 200);
    const { credential } = (await exchange.json()) as { credential: string };
    assert.ok(credential);
    const pull = await fetch(base + "/api/vault/pull", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
      body: "{}",
    });
    assert.equal(pull.status, 200);
    assert.equal(((await pull.json()) as any).session_id, sidB1);
    const exchangeAgain = await fetch(base + "/api/vault/exchange", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session_id: sidB1, bootstrap_token: bootToken }),
    });
    assert.equal(exchangeAgain.status, 401, "bootstrap tokens exchange exactly once");

    // ---- SSE: tenant A receives only tenant A events ----
    const sseRes = await fetch(base + "/api/events", { headers: asA, signal: abort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let received = "";
    const pump = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          received += decoder.decode(value);
        }
      } catch {
        /* aborted at cleanup */
      }
    })();
    const waitFor = async (cond: () => boolean, ms: number): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (cond()) return true;
        await new Promise((r) => setTimeout(r, 25));
      }
      return cond();
    };
    assert.ok(await waitFor(() => received.includes(": connected"), 3_000));
    daemon.store.appendEvent(seedEvent("tenant-b", sidB1, daemon.store.lastSeq("tenant-b", sidB1) + 1, "intent.note_left", { text: "for B only" }));
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!received.includes(sidB1), "tenant A stream must not carry tenant B events");
    daemon.store.appendEvent(seedEvent("tenant-a", sidA1, daemon.store.lastSeq("tenant-a", sidA1) + 1, "intent.note_left", { text: "for A" }));
    assert.ok(await waitFor(() => received.includes(sidA1), 3_000), "tenant A receives its own event");
    abort.abort();
    await pump.catch(() => undefined);
  } finally {
    abort.abort();
    await cleanup(daemon, dataDir, dash);
  }
});
