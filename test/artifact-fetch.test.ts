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
import { ackedArtifactIds } from "../src/artifact-capture.js";
import {
  ARTIFACT_NOT_FOUND_BODY,
  contentDispositionForFilename,
  sanitizeDownloadMime,
} from "../src/dashboard-artifacts.js";
import { TEST_ASSERTION_SECRET, craftAssertion } from "./helpers/tenant-assertion.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";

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

async function startRig(withKeyring = true): Promise<Rig> {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-artifact-fetch-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: new EntitlementGate({
      client: { check: () => Promise.resolve("entitled") } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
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

void test("artifact fetch: list, download, and ack over real sweep custody", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const { sessionId, files } = await makeCustody(rig);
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
  } finally {
    await rig.cleanup();
  }
});

void test("artifact fetch: cross-tenant, unknown, phantom, and assertion failures share one discipline", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const { sessionId } = await makeCustody(rig);
    const listPath = `/api/sessions/${sessionId}/artifacts`;
    const list = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.equal(list.status, 200);
    const listBody = list.body as ArtifactListBody;
    const realId = listBody.artifacts[0].artifact_id;

    // A shape-complete but wrong-sha capture: the presence fold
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
    const principalA = tenantPrincipal(TENANT_A);
    assert.ok(
      rig.daemon.getState(sessionId, principalA)!.artifacts.some((a) => a.artifact_id === "phantom-artifact"),
      "fold lists the phantom (shape holds, hash unchecked there)",
    );
    const listAfterPhantom = await callArtifact(rig, "GET", listPath, gateway(TENANT_A));
    assert.deepEqual(
      (listAfterPhantom.body as ArtifactListBody).artifacts.map((a) => a.artifact_id),
      listBody.artifacts.map((a) => a.artifact_id),
      "list never surfaces the phantom",
    );
    const phantomDownload = await callArtifact(
      rig,
      "GET",
      `${listPath}/phantom-artifact`,
      gateway(TENANT_A),
    );
    assert.equal(phantomDownload.status, 404);
    assert.equal(phantomDownload.text, NOT_FOUND_TEXT);
    const phantomAck = await callArtifact(
      rig,
      "POST",
      `${listPath}/phantom-artifact/ack`,
      gateway(TENANT_A),
    );
    assert.equal(phantomAck.status, 404);
    assert.equal(phantomAck.text, NOT_FOUND_TEXT);

    // Every not-found path answers byte-identical bodies.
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

    // Missing assertion fails closed with zero artifact data.
    const noAssertion = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
    });
    assert.equal(noAssertion.status, 401);
    assert.deepEqual(noAssertion.body, { error: "assertion_required" });
    assert.ok(!noAssertion.text.includes("report"), "no artifact data crosses a refused call");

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

    // Forged signature refuses as bad_signature.
    const forged = await callArtifact(rig, "GET", listPath, {
      authorization: `Bearer ${MCP}`,
      [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: TENANT_A, secret: "wrong-secret" }),
    });
    assert.equal(forged.status, 401);
    assert.deepEqual(forged.body, { error: "assertion_bad_signature" });

    // Expired assertion refuses as expired.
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

    // One assertion, one use: a replayed jti refuses.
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

void test("artifact fetch units: header sanitizers and acked-id reader", () => {
  assert.equal(sanitizeDownloadMime("text/plain"), "text/plain");
  assert.equal(sanitizeDownloadMime("application/octet-stream"), "application/octet-stream");
  assert.equal(sanitizeDownloadMime("text/plain; charset=utf-8"), "application/octet-stream");
  assert.equal(sanitizeDownloadMime("text/plain\r\nx-injected: 1"), "application/octet-stream");
  assert.equal(sanitizeDownloadMime(""), "application/octet-stream");
  assert.equal(sanitizeDownloadMime("not a mime"), "application/octet-stream");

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
