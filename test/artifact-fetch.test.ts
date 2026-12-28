// CAC-96 artifact fetch surface: list, download, and ack behind
// the gateway tenant assertion (src/dashboard-artifacts.ts).
// Integration tests drive a real local-provider session outbox
// sweep into custody, then exercise the HTTP routes. Unit tests
// cover the download header sanitizers, the acked-id reader, and
// the fold drop. Assertions are minted fresh per request because
// verification consumes each jti exactly once.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBroker, type Broker } from "../src/broker.js";
import { Daemon } from "../src/daemon.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { tenantPrincipal } from "../src/principal.js";
import {
  CAC_ASSERTION_HEADER_NAME,
  CAC_ASSERTION_TTL_MS,
  type AssertionKeyring,
} from "../src/tenant-assertion.js";
import { ackedArtifactIdFromPayload, ackedArtifactIds } from "../src/artifact-capture.js";
import {
  ARTIFACT_NOT_FOUND_BODY,
  contentDispositionForFilename,
  sanitizeDownloadMime,
} from "../src/dashboard-artifacts.js";
import { TEST_ASSERTION_SECRET, craftAssertion } from "./helpers/tenant-assertion.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";
import { isFinishedStatus } from "../src/dashboard-format.js";

const DASH = "test-dashboard-password";
const MCP = "test-mcp-credential";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const KEYRING: AssertionKeyring = {
  current: { kid: "k1", secret: TEST_ASSERTION_SECRET },
};
const NOT_FOUND_TEXT = JSON.stringify(ARTIFACT_NOT_FOUND_BODY);

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

interface Rig {
  base: string;
  daemon: Daemon;
  dash: RunningDashboard;
  cleanup: () => Promise<void>;
}

async function startRig(
  withKeyring = true,
  makeBroker?: (dataDir: string) => Broker,
): Promise<Rig> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-artifact-fetch-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: new EntitlementGate({
      client: { check: () => Promise.resolve("entitled") } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
    ...(makeBroker ? { broker: makeBroker(dataDir) } : {}),
  });
  daemon.start();
  const dash = await startDashboard(daemon, {
    token: DASH,
    port: 0,
    mcp: {
      server: new McpServer(daemon),
      token: MCP,
      assertionKeyring: withKeyring ? KEYRING : null,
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

/** Service credential plus a fresh assertion for the tenant. */
function gateway(tenant: string): Record<string, string> {
  return {
    authorization: `Bearer ${MCP}`,
    [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: tenant }),
  };
}

interface ArtifactMeta {
  artifact_id: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
}

interface ArtifactListBody {
  session_id: string;
  artifacts: ArtifactMeta[];
}

interface ArtifactAckBody {
  ok: boolean;
  session_id: string;
  artifact_id: string;
  seq: number;
  type: string;
}

function parseJsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function callArtifact(
  rig: Rig,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; text: string; body: unknown; headers: Headers }> {
  const res = await fetch(rig.base + path, { method, headers });
  const text = await res.text();
  return { status: res.status, text, body: parseJsonOrNull(text), headers: res.headers };
}

/**
 * Real sweep custody: a local-provider session writes two outbox
 * files (one nested text, one binary), then stops. Returns the
 * session id and the expected bytes per filename.
 */
async function makeCustody(rig: Rig): Promise<{
  sessionId: string;
  files: { filename: string; bytes: Buffer }[];
}> {
  const principal = tenantPrincipal(TENANT_A);
  const created = await rig.daemon.createSession({ environment: "default", principal });
  const sid = created.session_id;
  const reportBytes = Buffer.from("deliverable report\n", "utf8");
  const binaryBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x10, 0x42]);
  const agent = rig.daemon.agentFor(sid, principal);
  await agent.write("outbox/sub dir/report final.txt", reportBytes.toString("utf8"));
  await agent.exec(
    `printf '%s' '${binaryBytes.toString("base64")}' | base64 -d > 'outbox/raw bytes.bin'`,
  );
  await rig.daemon.flushEvents();
  await rig.daemon.stopSession(sid, principal);
  return {
    sessionId: sid,
    files: [
      { filename: "raw bytes.bin", bytes: binaryBytes },
      { filename: "sub dir/report final.txt", bytes: reportBytes },
    ],
  };
}

/** Custody rig for the split behaviour tests: rig plus a swept session and one real artifact id. */
async function makeCustodyRig(): Promise<{
  rig: Rig;
  sessionId: string;
  listPath: string;
  realId: string;
}> {
  const rig = await startRig();
  const { sessionId } = await makeCustody(rig);
  const listPath = `/api/sessions/${sessionId}/artifacts`;
  const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
  assert.equal(list.status, 200);
  const realId = (list.body as ArtifactListBody).artifacts[0].artifact_id;
  return { rig, sessionId, listPath, realId };
}

void test("artifact fetch: list, download, and ack over real sweep custody", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const { sessionId, files } = await makeCustody(rig);
    // CAC-97: the stop outcome is held non-terminal while both
    // swept artifacts stay unacked.
    const heldState = rig.daemon.getState(sessionId, tenantPrincipal(TENANT_A))!;
    assert.equal(heldState.status, "completing", "stop with pending custody folds completing");
    assert.equal(isFinishedStatus(heldState.status), false, "completing is not a finished status");
    const listPath = `/api/sessions/${sessionId}/artifacts`;

    const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.equal(list.status, 200);
    const listBody = list.body as ArtifactListBody;
    assert.deepEqual(Object.keys(listBody).sort(), ["artifacts", "session_id"]);
    assert.equal(listBody.session_id, sessionId);
    const expected = files.map((f) => ({
      artifact_id: listBody.artifacts.find(
        (a) => a.filename === f.filename,
      )?.artifact_id as string,
      filename: f.filename,
      mime: f.filename.endsWith(".txt") ? "text/plain" : "application/octet-stream",
      size: f.bytes.length,
      sha256: sha256Hex(f.bytes),
    }));
    assert.deepEqual(listBody.artifacts, expected, "list metadata is exact and hash-true");

    // Download: bytes are byte-identical and hash to the listed sha256.
    const report = expected.find((e) => e.filename === "sub dir/report final.txt")!;
    const reportBytes = files.find((f) => f.filename === report.filename)!.bytes;
    const download = await callArtifact(
      rig,
      "GET",
      `${listPath}/${report.artifact_id}`,
      gateway(TENANT_A),
    );
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "text/plain");
    assert.equal(
      download.headers.get("content-disposition"),
      'attachment; filename="report final.txt"',
      "basename only, quoted",
    );
    const downloaded = Buffer.from(download.text, "utf8");
    assert.deepEqual(downloaded, reportBytes, "download bytes match the outbox file");
    assert.equal(sha256Hex(downloaded), report.sha256, "download hashes to the recorded sha256");

    // Ack: 201 with the documented body; the event persists.
    const ack = await callArtifact(
      rig,
      "POST",
      `${listPath}/${report.artifact_id}/ack`,
      gateway(TENANT_A),
    );
    assert.equal(ack.status, 201);
    const ackBody = ack.body as ArtifactAckBody;
    assert.deepEqual(Object.keys(ackBody).sort(), [
      "artifact_id",
      "ok",
      "seq",
      "session_id",
      "type",
    ]);
    assert.equal(ackBody.ok, true);
    assert.equal(ackBody.session_id, sessionId);
    assert.equal(ackBody.artifact_id, report.artifact_id);
    assert.equal(ackBody.type, "session.artifact_acked");
    const ackEvents = rig.daemon.store
      .getEvents(TENANT_A, sessionId)
      .filter((e) => e.type === "session.artifact_acked");
    assert.equal(ackEvents.length, 1);
    assert.equal(ackEvents[0].seq, ackBody.seq);
    assert.deepEqual(ackEvents[0].payload, { artifact_id: report.artifact_id });

    // Observable purge: list drops the artifact, download and a
    // second ack answer the shared 404, the fold drops it, and
    // the custody events stay on the append-only log.
    const afterList = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.equal(afterList.status, 200);
    assert.deepEqual(
      (afterList.body as ArtifactListBody).artifacts.map((a) => a.filename),
      ["raw bytes.bin"],
      "acked artifact leaves the list; the other stays",
    );
    const afterDownload = await callArtifact(
      rig,
      "GET",
      `${listPath}/${report.artifact_id}`,
      gateway(TENANT_A),
    );
    assert.equal(afterDownload.status, 404);
    assert.equal(afterDownload.text, NOT_FOUND_TEXT);
    const doubleAck = await callArtifact(
      rig,
      "POST",
      `${listPath}/${report.artifact_id}/ack`,
      gateway(TENANT_A),
    );
    assert.equal(doubleAck.status, 404);
    assert.equal(doubleAck.text, NOT_FOUND_TEXT);
    const principalA = tenantPrincipal(TENANT_A);
    const state = rig.daemon.getState(sessionId, principalA)!;
    assert.deepEqual(
      state.artifacts.map((a) => a.filename),
      ["raw bytes.bin"],
      "fold drops the acked artifact",
    );
    const custodyEvents = rig.daemon.store
      .getEvents(TENANT_A, sessionId)
      .filter((e) => e.type === "session.artifact_captured");
    assert.equal(custodyEvents.length, 2, "custody rows stay on the append-only log");
    assert.equal(state.status, "completing", "one artifact still unacked: still completing");
    // Acking the last pending artifact releases the held stopped outcome.
    const raw = expected.find((e) => e.filename === "raw bytes.bin")!;
    const finalAck = await callArtifact(rig, "POST", `${listPath}/${raw.artifact_id}/ack`, gateway(TENANT_A));
    assert.equal(finalAck.status, 201);
    const released = rig.daemon.getState(sessionId, tenantPrincipal(TENANT_A))!;
    assert.equal(released.status, "stopped", "the final ack releases the stop outcome");
    assert.equal(isFinishedStatus(released.status), true);
    assert.deepEqual(released.artifacts, []);
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch CAC-97: complete holds completing through list/download/ack until the ack releases done", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const principal = tenantPrincipal(TENANT_A);
    const created = await rig.daemon.createSession({ environment: "default", principal });
    const sid = created.session_id;
    const bytes = Buffer.from("deliverable at complete\n", "utf8");
    await rig.daemon.agentFor(sid, principal).write("outbox/report.txt", bytes.toString("utf8"));
    await rig.daemon.flushEvents();
    await rig.daemon.completeSession(sid, principal, "work done");

    const held = rig.daemon.getState(sid, principal)!;
    assert.equal(held.status, "completing", "completed session with pending custody folds completing");
    assert.equal(isFinishedStatus(held.status), false);
    assert.equal(held.artifacts.length, 1, "the complete-time sweep landed custody");
    // Teardown stop removes the live handle but cannot erase the
    // held done outcome; archive still waits for the terminal fold.
    await rig.daemon.stopSession(sid, principal);
    const tornDown = rig.daemon.getState(sid, principal)!;
    assert.equal(tornDown.status, "completing", "teardown stop keeps the done outcome held");
    assert.equal(rig.daemon.isSessionLive(sid, principal), false, "no live handle blocks the archive path");
    // Archive waits for the terminal fold.
    await assert.rejects(
      rig.daemon.setSessionArchived(sid, true, principal),
      /acknowledge this session's artifacts before archiving/,
      "a completing session cannot archive yet, and the conflict names the ack",
    );

    const listPath = `/api/sessions/${sid}/artifacts`;
    const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.equal(list.status, 200);
    const listed = (list.body as ArtifactListBody).artifacts;
    assert.equal(listed.length, 1);
    assert.equal(listed[0].artifact_id, held.artifacts[0].artifact_id);
    const download = await callArtifact(rig, "GET", `${listPath}/${listed[0].artifact_id}`, gateway(TENANT_A));
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(download.text, "utf8"), bytes, "download serves the swept bytes during the hold");
    assert.equal(
      rig.daemon.getState(sid, principal)!.status,
      "completing",
      "a download alone does not release the hold",
    );

    const ack = await callArtifact(rig, "POST", `${listPath}/${listed[0].artifact_id}/ack`, gateway(TENANT_A));
    assert.equal(ack.status, 201);
    const released = rig.daemon.getState(sid, principal)!;
    assert.equal(released.status, "done", "the ack releases the held completed outcome");
    assert.equal(isFinishedStatus(released.status), true);
    assert.deepEqual(released.artifacts, []);
    assert.equal(released.completion?.summary, "work done");
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: a wrong-sha phantom never surfaces in list, download, or ack", { timeout: 120_000 }, async () => {
  const { rig, sessionId, listPath } = await makeCustodyRig();
  try {
    const before = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    const beforeIds = (before.body as ArtifactListBody).artifacts.map((a) => a.artifact_id);
    // Shape-complete but wrong-sha capture: the presence fold
    // lists it, the assembler rejects it, and fetch never does.
    const phantomBytes = Buffer.from("phantom body\n", "utf8");
    rig.daemon.store.appendEvent({
      tenant_id: TENANT_A,
      session_id: sessionId,
      seq: rig.daemon.store.lastSeq(TENANT_A, sessionId) + 1,
      type: "session.artifact_captured",
      ts: new Date().toISOString(),
      payload: {
        artifact_id: "phantom-artifact",
        filename: "phantom.txt",
        mime: "text/plain",
        size: phantomBytes.length,
        sha256: "0".repeat(64),
        part_index: 0,
        part_count: 1,
        content_base64: phantomBytes.toString("base64"),
      },
    });
    assert.ok(
      rig.daemon.getState(sessionId, tenantPrincipal(TENANT_A))!.artifacts.some((a) => a.artifact_id === "phantom-artifact"),
      "fold lists the phantom (shape holds, hash unchecked there)",
    );
    const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.deepEqual(
      (list.body as ArtifactListBody).artifacts.map((a) => a.artifact_id),
      beforeIds,
      "list never surfaces the phantom",
    );
    const download = await callArtifact(rig, "GET", `${listPath}/phantom-artifact`, gateway(TENANT_A));
    assert.equal(download.status, 404);
    assert.equal(download.text, NOT_FOUND_TEXT);
    const ack = await callArtifact(rig, "POST", `${listPath}/phantom-artifact/ack`, gateway(TENANT_A));
    assert.equal(ack.status, 404);
    assert.equal(ack.text, NOT_FOUND_TEXT);
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: every not-found path answers the one constant body", { timeout: 120_000 }, async () => {
  const { rig, listPath, realId } = await makeCustodyRig();
  try {
    const notFounds = [
      await callArtifact(rig, "GET", listPath, gateway(TENANT_B)),
      await callArtifact(rig, "GET", `/api/sessions/nope-artifacts/artifacts`, gateway(TENANT_A)),
      await callArtifact(rig, "GET", `${listPath}/${realId}`, gateway(TENANT_B)),
      await callArtifact(rig, "GET", `${listPath}/nope-artifact`, gateway(TENANT_A)),
      await callArtifact(rig, "GET", `/api/sessions/nope-artifacts/artifacts/${realId}`, gateway(TENANT_A)),
      await callArtifact(rig, "POST", `${listPath}/${realId}/ack`, gateway(TENANT_B)),
      await callArtifact(rig, "POST", `${listPath}/nope-artifact/ack`, gateway(TENANT_A)),
    ];
    for (const [i, res] of notFounds.entries()) {
      assert.equal(res.status, 404, `not-found case ${i}`);
      assert.equal(res.text, NOT_FOUND_TEXT, `not-found case ${i} body is the one constant`);
    }
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: missing assertion fails closed with zero artifact data", { timeout: 120_000 }, async () => {
  const { rig, listPath } = await makeCustodyRig();
  try {
    const res = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
    });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: "assertion_required" });
    assert.ok(!res.text.includes("report"), "no artifact data crosses a refused call");
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: assertion without the service credential refuses", { timeout: 120_000 }, async () => {
  const { rig, listPath } = await makeCustodyRig();
  try {
    // Dashboard credential plus a valid assertion still refuses:
    // the dashboard password is not the service credential, and
    // the operator path gets nothing special on this surface.
    const dashBearer = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${DASH}`,
      [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: TENANT_A }),
    });
    assert.equal(dashBearer.status, 401);
    assert.deepEqual(dashBearer.body, { error: "assertion_without_service_credential" });

    // Assertion alone, without the service credential, refuses.
    const assertionOnly = await callArtifact(rig, "GET", listPath, {
      [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: TENANT_A }),
    });
    assert.equal(assertionOnly.status, 401);
    assert.deepEqual(assertionOnly.body, { error: "assertion_without_service_credential" });
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: forged and expired assertions refuse with typed codes", { timeout: 120_000 }, async () => {
  const { rig, listPath } = await makeCustodyRig();
  try {
    const forged = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
      [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: TENANT_A, secret: "wrong-secret" }),
    });
    assert.equal(forged.status, 401);
    assert.deepEqual(forged.body, { error: "assertion_bad_signature" });

    const past = Date.now() - CAC_ASSERTION_TTL_MS - 1000;
    const expired = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
      [CAC_ASSERTION_HEADER_NAME]: craftAssertion({
        sub: TENANT_A,
        iat: past,
        exp: past + CAC_ASSERTION_TTL_MS,
      }),
    });
    assert.equal(expired.status, 401);
    assert.deepEqual(expired.body, { error: "assertion_expired" });
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: a replayed assertion refuses on second use", { timeout: 120_000 }, async () => {
  const { rig, listPath } = await makeCustodyRig();
  try {
    const oneShot = craftAssertion({ sub: TENANT_A });
    const firstUse = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
      [CAC_ASSERTION_HEADER_NAME]: oneShot,
    });
    assert.equal(firstUse.status, 200);
    const replay = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
      [CAC_ASSERTION_HEADER_NAME]: oneShot,
    });
    assert.equal(replay.status, 401);
    assert.deepEqual(replay.body, { error: "assertion_replayed" });
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: auth resolves before the method gate", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    // Wrong-method probes meet the assertion gate first: no
    // unauthenticated 405 side path, and the probe consumes the
    // same throttle budget as a real call.
    const unauthenticated = await callArtifact(rig, "DELETE", "/api/sessions/sess/artifacts", {
      authorization: `Bearer ${MCP}`,
    });
    assert.equal(unauthenticated.status, 401);
    assert.deepEqual(unauthenticated.body, { error: "assertion_required" });

    // Past the gate, the method check answers 405 as before.
    const wrongMethod = await callArtifact(rig, "DELETE", "/api/sessions/sess/artifacts", gateway(TENANT_A));
    assert.equal(wrongMethod.status, 405);
    assert.deepEqual(wrongMethod.body, { error: "method not allowed on this route" });
    const getOnAck = await callArtifact(rig, "GET", "/api/sessions/sess/artifacts/a-1/ack", gateway(TENANT_A));
    assert.equal(getOnAck.status, 405);
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: Unicode filename downloads with a sanitized disposition", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const store = rig.daemon.store;
    store.registerSession({
      tenant_id: TENANT_A,
      session_id: "sess-unicode",
      environment: "default",
      project: "p",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/sess-unicode",
      kind: "run",
    });
    const bytes = Buffer.from("unicode body\n", "utf8");
    const filename = "レポート 📄.txt";
    store.appendEvent({
      tenant_id: TENANT_A,
      session_id: "sess-unicode",
      seq: 1,
      type: "session.artifact_captured",
      ts: new Date().toISOString(),
      payload: {
        artifact_id: "unicode-artifact",
        filename,
        mime: "text/plain",
        size: bytes.length,
        sha256: sha256Hex(bytes),
        part_index: 0,
        part_count: 1,
        content_base64: bytes.toString("base64"),
      },
    });
    const listPath = "/api/sessions/sess-unicode/artifacts";
    const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.equal(list.status, 200);
    assert.equal(
      (list.body as ArtifactListBody).artifacts[0].filename,
      filename,
      "list keeps the true Unicode filename",
    );
    const download = await callArtifact(rig, "GET", `${listPath}/unicode-artifact`, gateway(TENANT_A));
    assert.equal(download.status, 200, "Unicode names download instead of failing");
    assert.equal(download.headers.get("content-disposition"), 'attachment; filename="____ _.txt"');
    assert.deepEqual(Buffer.from(download.text, "utf8"), bytes);
    assert.equal(sha256Hex(Buffer.from(download.text, "utf8")), sha256Hex(bytes));
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: concurrent double-ack lands exactly one 201", { timeout: 120_000 }, async () => {
  // Delayed broker publish widens the race window: without the
  // serialized guard, both acks pass eligibility before either
  // lands. The guard re-checks inside the per-session chain.
  const rig = await startRig(true, (dataDir) => {
    const inner = new LocalBroker(join(dataDir, "broker.db"));
    return {
      publish: async (ev) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return inner.publish(ev);
      },
      receive: (max) => inner.receive(max),
      ack: (id) => inner.ack(id),
      nack: (id, error) => inner.nack(id, error),
      pendingCount: () => inner.pendingCount(),
      listDlq: (tenantId) => inner.listDlq(tenantId),
      close: () => inner.close(),
    };
  });
  try {
    const store = rig.daemon.store;
    store.registerSession({
      tenant_id: TENANT_A,
      session_id: "sess-concurrent",
      environment: "default",
      project: "p",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/sess-concurrent",
      kind: "run",
    });
    const bytes = Buffer.from("concurrent\n", "utf8");
    store.appendEvent({
      tenant_id: TENANT_A,
      session_id: "sess-concurrent",
      seq: 1,
      type: "session.artifact_captured",
      ts: new Date().toISOString(),
      payload: {
        artifact_id: "concurrent-artifact",
        filename: "concurrent.txt",
        mime: "text/plain",
        size: bytes.length,
        sha256: sha256Hex(bytes),
        part_index: 0,
        part_count: 1,
        content_base64: bytes.toString("base64"),
      },
    });
    const ackPath = "/api/sessions/sess-concurrent/artifacts/concurrent-artifact/ack";
    const [a, b] = await Promise.all([
      callArtifact(rig, "POST", ackPath, gateway(TENANT_A)),
      callArtifact(rig, "POST", ackPath, gateway(TENANT_A)),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [201, 404], "exactly one concurrent ack succeeds");
    const loser = a.status === 404 ? a : b;
    assert.equal(loser.text, NOT_FOUND_TEXT);
    const ackEvents = store
      .getEvents(TENANT_A, "sess-concurrent")
      .filter((e) => e.type === "session.artifact_acked");
    assert.equal(ackEvents.length, 1, "exactly one ack event lands");
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: unconfigured keyring fails closed", { timeout: 120_000 }, async () => {
  const rig = await startRig(false);
  try {
    const res = await callArtifact(rig, "GET", "/api/sessions/any/artifacts", gateway(TENANT_A));
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: "assertion_unconfigured" });
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: acking the latest copy never resurrects an earlier copy", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const store = rig.daemon.store;
    store.registerSession({
      tenant_id: TENANT_A,
      session_id: "sess-two-versions",
      environment: "default",
      project: "p",
      provider: "local",
      provider_ref: null,
      workdir: "/tmp/sess-two-versions",
      kind: "run",
    });
    const seedCapture = (seq: number, artifactId: string, body: string): void => {
      const bytes = Buffer.from(body, "utf8");
      store.appendEvent({
        tenant_id: TENANT_A,
        session_id: "sess-two-versions",
        seq,
        type: "session.artifact_captured",
        ts: new Date().toISOString(),
        payload: {
          artifact_id: artifactId,
          filename: "report.txt",
          mime: "text/plain",
          size: bytes.length,
          sha256: sha256Hex(bytes),
          part_index: 0,
          part_count: 1,
          content_base64: bytes.toString("base64"),
        },
      });
    };
    seedCapture(1, "version-1", "first\n");
    seedCapture(2, "version-2", "second\n");
    const listPath = "/api/sessions/sess-two-versions/artifacts";
    const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.deepEqual(
      (list.body as ArtifactListBody).artifacts.map((a) => a.artifact_id),
      ["version-2"],
      "latest complete copy wins the list",
    );
    const ack = await callArtifact(rig, "POST", `${listPath}/version-2/ack`, gateway(TENANT_A));
    assert.equal(ack.status, 201);
    const afterList = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.deepEqual(
      (afterList.body as ArtifactListBody).artifacts,
      [],
      "ack purges the filename, no resurrection",
    );
    const state = rig.daemon.getState("sess-two-versions", tenantPrincipal(TENANT_A))!;
    assert.deepEqual(state.artifacts, [], "fold agrees: nothing materializes");
    const staleAck = await callArtifact(rig, "POST", `${listPath}/version-1/ack`, gateway(TENANT_A));
    assert.equal(staleAck.status, 404);
    assert.equal(staleAck.text, NOT_FOUND_TEXT);
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch units: download mime sanitizer", () => {
  assert.equal(sanitizeDownloadMime("text/plain"), "text/plain");
  assert.equal(sanitizeDownloadMime("application/octet-stream"), "application/octet-stream");
  assert.equal(sanitizeDownloadMime("text/plain; charset=utf-8"), "application/octet-stream");
  assert.equal(sanitizeDownloadMime("text/plain\r\nx-injected: 1"), "application/octet-stream");
  assert.equal(sanitizeDownloadMime(""), "application/octet-stream");
  assert.equal(sanitizeDownloadMime("not a mime"), "application/octet-stream");
});

void test("artifact fetch units: content disposition sanitizer", () => {
  assert.equal(
    contentDispositionForFilename("sub dir/report final.txt"),
    'attachment; filename="report final.txt"',
  );
  assert.equal(
    contentDispositionForFilename('evil"name.txt'),
    'attachment; filename="evil_name.txt"',
  );
  assert.equal(
    contentDispositionForFilename("a\rb\nc.txt"),
    'attachment; filename="a_b_c.txt"',
  );
  assert.equal(contentDispositionForFilename("dir/"), 'attachment; filename="artifact"');
  assert.equal(contentDispositionForFilename(".."), 'attachment; filename="artifact"');
  assert.equal(
    contentDispositionForFilename("back\\slash.txt"),
    'attachment; filename="back_slash.txt"',
  );
  // Every codepoint above 0x7E replaces with one underscore:
  // CJK chars and one emoji codepoint each become a single "_".
  assert.equal(
    contentDispositionForFilename("レポート 📄.txt"),
    'attachment; filename="____ _.txt"',
  );
  assert.equal(contentDispositionForFilename("café.txt"), 'attachment; filename="caf_.txt"');
  assert.equal(contentDispositionForFilename("plain-ascii.txt"), 'attachment; filename="plain-ascii.txt"');
});

void test("artifact fetch units: ack payload extractor and acked-id reader", () => {
  assert.equal(ackedArtifactIdFromPayload({ artifact_id: "a-1" }), "a-1");
  assert.equal(ackedArtifactIdFromPayload({ artifact_id: "" }), null);
  assert.equal(ackedArtifactIdFromPayload({ artifact_id: 7 }), null);
  assert.equal(ackedArtifactIdFromPayload({}), null);
  assert.equal(ackedArtifactIdFromPayload(null), null);
  assert.equal(ackedArtifactIdFromPayload(["a-1"]), null);
  assert.equal(ackedArtifactIdFromPayload("a-1"), null);

  const acked = ackedArtifactIds([
    { type: "session.artifact_captured", payload: { artifact_id: "a-1" } },
    { type: "session.artifact_acked", payload: { artifact_id: "a-1" } },
    { type: "session.artifact_acked", payload: { artifact_id: "a-2" } },
    { type: "session.artifact_acked", payload: { artifact_id: "" } },
    { type: "session.artifact_acked", payload: {} },
    { type: "session.artifact_acked", payload: null },
    { type: "session.artifact_acked" },
    { type: "other.event", payload: { artifact_id: "a-3" } },
    null as unknown as { type?: unknown; payload?: unknown },
  ]);
  assert.deepEqual([...acked].sort(), ["a-1", "a-2"]);
});
