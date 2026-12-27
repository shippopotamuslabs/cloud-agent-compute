// CAC-99 artifact egress proof: the epic-level lifecycle end to
// end over a real local-provider session. Each test maps to one
// proof bullet: the completing hold and hash-true list/download/
// ack purge, cross-tenant 404 parity, outside-outbox exclusion,
// interrupted transfer across a daemon restart, and the Office
// preview pair riding custody beside its document.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon.js";
import { SessionAgent } from "../src/agent.js";
import { McpServer } from "../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../src/dashboard.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { tenantPrincipal } from "../src/principal.js";
import { CAC_ASSERTION_HEADER_NAME, type AssertionKeyring } from "../src/tenant-assertion.js";
import { ARTIFACT_NOT_FOUND_BODY } from "../src/dashboard-artifacts.js";
import { SESSION_OUTBOX_DIR } from "../src/artifact-outbox.js";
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
  dataDir: string;
  daemon: Daemon;
  dash: RunningDashboard;
  base: string;
  close: () => Promise<void>;
}

async function startRigAt(dataDir: string, opts?: { disableReaper?: boolean }): Promise<Rig> {
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: new EntitlementGate({
      client: { check: () => Promise.resolve("entitled") } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
    ...(opts?.disableReaper ? { spriteReaper: { enabled: false } } : {}),
  });
  daemon.start();
  const dash = await startDashboard(daemon, {
    token: DASH,
    port: 0,
    mcp: {
      server: new McpServer(daemon),
      token: MCP,
      assertionKeyring: KEYRING,
    },
  });
  return {
    dataDir,
    daemon,
    dash,
    base: `http://127.0.0.1:${dash.port}`,
    close: async () => {
      await dash.close();
      await daemon.shutdown();
    },
  };
}

async function startRig(): Promise<Rig> {
  return startRigAt(mkdtempSync(join(tmpdir(), "cac-artifact-egress-")));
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

interface CallResult {
  status: number;
  text: string;
  bytes: Buffer;
  body: unknown;
  headers: Headers;
}

async function callArtifact(
  rig: Rig,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<CallResult> {
  const res = await fetch(rig.base + path, { method, headers });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString("utf8");
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = null;
  }
  return { status: res.status, text, bytes, body, headers: res.headers };
}

async function listArtifacts(rig: Rig, sid: string, tenant: string): Promise<ArtifactMeta[]> {
  const res = await callArtifact(rig, "GET", `/api/sessions/${sid}/artifacts`, gateway(tenant));
  assert.equal(res.status, 200, res.text);
  assert.equal((res.body as ArtifactListBody).session_id, sid);
  return (res.body as ArtifactListBody).artifacts;
}

async function downloadArtifact(
  rig: Rig,
  sid: string,
  artifactId: string,
  tenant: string,
): Promise<CallResult> {
  return callArtifact(rig, "GET", `/api/sessions/${sid}/artifacts/${artifactId}`, gateway(tenant));
}

async function ackArtifact(rig: Rig, sid: string, artifactId: string, tenant: string): Promise<CallResult> {
  return callArtifact(rig, "POST", `/api/sessions/${sid}/artifacts/${artifactId}/ack`, gateway(tenant));
}

/** Create a session, populate its workspace, then complete it into the hold. */
async function createHeldSession(
  rig: Rig,
  tenant: string,
  populate: (agent: SessionAgent) => Promise<void>,
): Promise<string> {
  const principal = tenantPrincipal(tenant);
  const created = await rig.daemon.createSession({ environment: "default", principal });
  const sid = created.session_id;
  await populate(rig.daemon.agentFor(sid, principal));
  await rig.daemon.flushEvents();
  await rig.daemon.completeSession(sid, principal, "work done");
  return sid;
}

/** Write exact bytes through the guest shell, base64 as the transport. */
async function writeBytes(agent: SessionAgent, relPath: string, bytes: Buffer): Promise<void> {
  assert.equal(relPath.includes("'"), false, "test paths carry no shell quotes");
  await agent.exec(`printf '%s' '${bytes.toString("base64")}' | base64 -d > '${relPath}'`);
}

function eventsOfType(rig: Rig, tenant: string, sid: string, type: string): { payload: Record<string, unknown> }[] {
  return rig.daemon.store
    .getEvents(tenant, sid)
    .filter((e) => e.type === type)
    .map((e) => ({ payload: e.payload }));
}

void test("artifact egress proof: lifecycle holds completing, hash-true list and download, ack purges to done", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const bytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x10, 0x42, 0x00, 0x7f, 0x80, 0x20]);
    const sid = await createHeldSession(rig, TENANT_A, async (agent) => {
      await writeBytes(agent, "outbox/deliverable.bin", bytes);
    });

    const held = rig.daemon.getState(sid, tenantPrincipal(TENANT_A))!;
    assert.equal(held.status, "completing", "complete holds completing while custody stays unacked");
    assert.equal(isFinishedStatus(held.status), false);

    const listed = await listArtifacts(rig, sid, TENANT_A);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].filename, "deliverable.bin");
    assert.equal(listed[0].size, bytes.length);
    assert.equal(listed[0].sha256, sha256Hex(bytes), "listed SHA-256 equals the hash of the written bytes");

    const download = await downloadArtifact(rig, sid, listed[0].artifact_id, TENANT_A);
    assert.equal(download.status, 200);
    assert.deepEqual(download.bytes, bytes, "download is byte-identical to the outbox file");
    assert.equal(sha256Hex(download.bytes), listed[0].sha256);
    assert.equal(
      rig.daemon.getState(sid, tenantPrincipal(TENANT_A))!.status,
      "completing",
      "a download alone does not release the hold",
    );

    const ack = await ackArtifact(rig, sid, listed[0].artifact_id, TENANT_A);
    assert.equal(ack.status, 201, ack.text);

    assert.deepEqual(await listArtifacts(rig, sid, TENANT_A), [], "ack purges the artifact from the list");
    const purged = await downloadArtifact(rig, sid, listed[0].artifact_id, TENANT_A);
    assert.equal(purged.status, 404);
    assert.equal(purged.text, NOT_FOUND_TEXT);

    const released = rig.daemon.getState(sid, tenantPrincipal(TENANT_A))!;
    assert.equal(released.status, "done", "the ack releases the held completed outcome to done");
    assert.equal(isFinishedStatus(released.status), true);
    assert.deepEqual(released.artifacts, []);
    assert.equal(eventsOfType(rig, TENANT_A, sid, "session.artifact_acked").length, 1);
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

void test("artifact egress proof: cross-tenant list, download, and ack match the unknown-id 404 byte for byte", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const sid = await createHeldSession(rig, TENANT_A, async (agent) => {
      await agent.write("outbox/report.txt", "tenant a deliverable\n");
    });
    const listed = await listArtifacts(rig, sid, TENANT_A);
    assert.equal(listed.length, 1);
    const realId = listed[0].artifact_id;

    // Unknown-id references under the owning tenant.
    const unknownList = await callArtifact(rig, "GET", "/api/sessions/nope-session/artifacts", gateway(TENANT_A));
    const unknownDownload = await downloadArtifact(rig, sid, "nope-artifact", TENANT_A);
    const unknownAck = await ackArtifact(rig, sid, "nope-artifact", TENANT_A);

    // The same three routes against tenant A's session and
    // artifact under tenant B's assertion.
    const crossList = await callArtifact(rig, "GET", `/api/sessions/${sid}/artifacts`, gateway(TENANT_B));
    const crossDownload = await downloadArtifact(rig, sid, realId, TENANT_B);
    const crossAck = await ackArtifact(rig, sid, realId, TENANT_B);

    const pairs: [string, CallResult, CallResult][] = [
      ["list", crossList, unknownList],
      ["download", crossDownload, unknownDownload],
      ["ack", crossAck, unknownAck],
    ];
    for (const [route, cross, unknown] of pairs) {
      assert.equal(unknown.status, 404, `unknown-id ${route} answers 404`);
      assert.equal(cross.status, 404, `cross-tenant ${route} answers 404`);
      assert.equal(cross.text, unknown.text, `cross-tenant ${route} body is byte-identical to the unknown-id body`);
      assert.equal(cross.text, NOT_FOUND_TEXT, `cross-tenant ${route} body is the one constant`);
    }

    // The refused cross-tenant ack changed nothing for tenant A.
    const after = await listArtifacts(rig, sid, TENANT_A);
    assert.deepEqual(
      after.map((a) => a.artifact_id),
      [realId],
      "tenant A's artifact survives tenant B's refused ack",
    );
    assert.equal(rig.daemon.getState(sid, tenantPrincipal(TENANT_A))!.status, "completing");
    assert.equal(eventsOfType(rig, TENANT_A, sid, "session.artifact_acked").length, 0);
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

void test("artifact egress proof: outside-outbox file never lists or downloads while its outbox sibling does", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  try {
    const keptBytes = Buffer.from("kept deliverable\n", "utf8");
    const outsideBytes = Buffer.from("outside the outbox\n", "utf8");
    const sid = await createHeldSession(rig, TENANT_A, async (agent) => {
      await agent.write("outbox/kept.txt", keptBytes.toString("utf8"));
      await agent.write("scratch.txt", outsideBytes.toString("utf8"));
    });

    const listed = await listArtifacts(rig, sid, TENANT_A);
    assert.deepEqual(
      listed.map((a) => a.filename),
      ["kept.txt"],
      "only the outbox sibling lists",
    );
    assert.equal(listed[0].sha256, sha256Hex(keptBytes));

    const download = await downloadArtifact(rig, sid, listed[0].artifact_id, TENANT_A);
    assert.equal(download.status, 200);
    assert.deepEqual(download.bytes, keptBytes, "the outbox sibling downloads byte-identical");

    // No artifact id exists for the outside file: neither the fold
    // nor the custody log ever names it or carries its bytes.
    const state = rig.daemon.getState(sid, tenantPrincipal(TENANT_A))!;
    assert.deepEqual(state.artifacts.map((a) => a.filename), ["kept.txt"]);
    const captured = eventsOfType(rig, TENANT_A, sid, "session.artifact_captured");
    assert.deepEqual(captured.map((e) => e.payload.filename), ["kept.txt"]);
    for (const part of captured) {
      const partBytes = Buffer.from(String(part.payload.content_base64), "base64");
      assert.notEqual(partBytes.toString("utf8"), outsideBytes.toString("utf8"), "outside bytes never ride custody");
    }
    assert.equal(
      rig.daemon.store.getEvents(TENANT_A, sid).some((e) => JSON.stringify(e.payload).includes("outside the outbox")),
      false,
      "the outside file content never lands on the event log",
    );
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
  }
});

void test("artifact egress proof: interrupted transfer resumes after restart with one ack and no duplicate custody", { timeout: 120_000 }, async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-artifact-egress-restart-"));
  const bytes = Buffer.from("resume after restart\n", "utf8");
  let sid!: string;
  let artifactId!: string;

  const rig1 = await startRigAt(dataDir);
  try {
    sid = await createHeldSession(rig1, TENANT_A, async (agent) => {
      await agent.write("outbox/report.txt", bytes.toString("utf8"));
    });
    assert.equal(rig1.daemon.getState(sid, tenantPrincipal(TENANT_A))!.status, "completing");
    const listed = await listArtifacts(rig1, sid, TENANT_A);
    assert.equal(listed.length, 1);
    artifactId = listed[0].artifact_id;

    // First transfer attempt: download landed, no ack followed.
    const first = await downloadArtifact(rig1, sid, artifactId, TENANT_A);
    assert.equal(first.status, 200);
    assert.deepEqual(first.bytes, bytes);
    assert.equal(
      rig1.daemon.getState(sid, tenantPrincipal(TENANT_A))!.status,
      "completing",
      "still completing after the unacked download",
    );
    assert.equal(eventsOfType(rig1, TENANT_A, sid, "session.artifact_captured").length, 1);
    assert.equal(eventsOfType(rig1, TENANT_A, sid, "session.artifact_acked").length, 0);
  } finally {
    await rig1.close();
  }

  // Restart a fresh daemon and dashboard on the same data dir,
  // following the CAC-97 restart pattern.
  const rig2 = await startRigAt(dataDir, { disableReaper: true });
  try {
    const held = rig2.daemon.getState(sid, tenantPrincipal(TENANT_A))!;
    assert.equal(held.status, "completing", "a fresh fold after restart reproduces the hold from the log alone");
    assert.deepEqual(held.artifacts.map((a) => a.artifact_id), [artifactId], "custody survives the restart");

    const resumed = await downloadArtifact(rig2, sid, artifactId, TENANT_A);
    assert.equal(resumed.status, 200);
    assert.deepEqual(resumed.bytes, bytes, "the resumed download serves the same bytes");
    assert.equal(sha256Hex(resumed.bytes), sha256Hex(bytes));

    const ack = await ackArtifact(rig2, sid, artifactId, TENANT_A);
    assert.equal(ack.status, 201, ack.text);

    const released = rig2.daemon.getState(sid, tenantPrincipal(TENANT_A))!;
    assert.equal(released.status, "done", "the post-restart ack releases the held outcome");
    assert.deepEqual(released.artifacts, []);
    assert.equal(eventsOfType(rig2, TENANT_A, sid, "session.artifact_acked").length, 1, "exactly one ack event lands");
    assert.equal(
      eventsOfType(rig2, TENANT_A, sid, "session.artifact_captured").length,
      1,
      "no duplicate captured artifacts land across the restart",
    );
    assert.deepEqual(await listArtifacts(rig2, sid, TENANT_A), []);
  } finally {
    await rig2.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// --- Preview pair (CAC-98 helper inside a real session) ---

const SETUP_SCRIPT = "docs/curated-environments/python-documents-data.sh";
const BEGIN_MARKER = "# BEGIN cac-render-preview";
const END_MARKER = "# END cac-render-preview";
const HEREDOC_DELIM = "CAC_RENDER_PREVIEW_EOF";

function repoFileText(relPath: string): string {
  return readFileSync(fileURLToPath(new URL(`../../${relPath}`, import.meta.url)), "utf8");
}

/** Extract the helper body from the setup script heredoc between markers. */
function extractHelper(): string {
  const lines = repoFileText(SETUP_SCRIPT).split("\n");
  const beginIndexes = lines.flatMap((line, i) => (line === BEGIN_MARKER ? [i] : []));
  const endIndexes = lines.flatMap((line, i) => (line === END_MARKER ? [i] : []));
  assert.equal(beginIndexes.length, 1, "setup script has one BEGIN marker");
  assert.equal(endIndexes.length, 1, "setup script has one END marker");
  const block = lines.slice(beginIndexes[0] + 1, endIndexes[0]);
  const heredocStart = block.findIndex((line) => line.includes(`<<'${HEREDOC_DELIM}'`));
  assert.notEqual(heredocStart, -1, "setup script has the quoted heredoc start");
  const heredocEnd = block.findIndex((line, i) => i > heredocStart && line === HEREDOC_DELIM);
  assert.notEqual(heredocEnd, -1, "setup script has the heredoc end line");
  return `${block.slice(heredocStart + 1, heredocEnd).join("\n")}\n`;
}

// Simplified fake soffice: the default-conversion path of the
// stub in test/cac-render-preview.test.ts.
const FAKE_SOFFICE = `#!/bin/bash
set -euo pipefail
outdir=""
input=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --outdir) outdir="$2"; shift 2 ;;
    --outdir=*) outdir="\${1#--outdir=}"; shift ;;
    --headless) shift ;;
    -env:*) shift ;;
    --convert-to) shift 2 ;;
    *) input="$1"; shift ;;
  esac
done
base="$(basename -- "$input")"
case "$base" in
  *.*) stem="\${base%.*}" ;;
  *) stem="$base" ;;
esac
if [ -z "$stem" ]; then
  stem="$base"
fi
printf 'fake-pdf:%s\\n' "$base" > "$outdir/$stem.pdf"
`;

void test("artifact egress proof: preview beside document downloads as a pair and acks to done", { timeout: 120_000 }, async () => {
  const rig = await startRig();
  const previewRoot = mkdtempSync(join(tmpdir(), "cac-egress-preview-"));
  try {
    const docBytes = Buffer.from("deterministic spreadsheet bytes\n", "utf8");
    const expectedPreview = Buffer.from("fake-pdf:report.xlsx\n", "utf8");
    const principal = tenantPrincipal(TENANT_A);
    const created = await rig.daemon.createSession({ environment: "default", principal });
    const sid = created.session_id;
    const agent = rig.daemon.agentFor(sid, principal);
    await agent.write("outbox/report.xlsx", docBytes.toString("utf8"));
    await rig.daemon.flushEvents();

    const record = rig.daemon.store.getSessionRecord(TENANT_A, sid);
    assert.ok(record?.workdir, "the local session records its workspace path");
    const workdir = record.workdir;
    const docPath = join(workdir, SESSION_OUTBOX_DIR, "report.xlsx");
    assert.equal(readFileSync(docPath, "utf8"), docBytes.toString("utf8"), "the document already sits in outbox/");

    // Install the extracted helper and a fake soffice, then run
    // the helper inside the session workspace.
    const binDir = join(previewRoot, "bin");
    mkdirSync(binDir, { recursive: true });
    const helper = join(previewRoot, "cac-render-preview");
    writeFileSync(helper, extractHelper());
    chmodSync(helper, 0o755);
    const soffice = join(binDir, "soffice");
    writeFileSync(soffice, FAKE_SOFFICE);
    chmodSync(soffice, 0o755);

    const run = spawnSync(helper, [docPath], {
      cwd: workdir,
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    });
    assert.equal(run.status, 0, run.stderr);
    const previewPath = `${docPath}.preview.pdf`;
    assert.equal(run.stdout, `${previewPath}\n`, "stdout carries only the preview path");
    assert.equal(existsSync(previewPath), true);
    assert.deepEqual(readFileSync(previewPath), expectedPreview);

    await rig.daemon.completeSession(sid, principal, "work done");
    assert.equal(rig.daemon.getState(sid, principal)!.status, "completing");

    const listed = await listArtifacts(rig, sid, TENANT_A);
    assert.deepEqual(
      listed.map((a) => a.filename).sort(),
      ["report.xlsx", "report.xlsx.preview.pdf"],
      "list shows the document and its preview pair",
    );

    const expectedByName = new Map<string, Buffer>([
      ["report.xlsx", docBytes],
      ["report.xlsx.preview.pdf", expectedPreview],
    ]);
    for (const meta of listed) {
      const expected = expectedByName.get(meta.filename)!;
      assert.equal(meta.sha256, sha256Hex(expected), `${meta.filename} hashes true in the list`);
      const download = await downloadArtifact(rig, sid, meta.artifact_id, TENANT_A);
      assert.equal(download.status, 200, meta.filename);
      assert.deepEqual(download.bytes, expected, `${meta.filename} downloads byte-identical`);
    }
    assert.equal(rig.daemon.getState(sid, principal)!.status, "completing", "downloads alone keep the hold");

    const byNameListed = new Map(listed.map((a) => [a.filename, a]));
    const firstAck = await ackArtifact(rig, sid, byNameListed.get("report.xlsx")!.artifact_id, TENANT_A);
    assert.equal(firstAck.status, 201, firstAck.text);
    assert.equal(
      rig.daemon.getState(sid, principal)!.status,
      "completing",
      "one artifact still pending: still held after the first ack",
    );
    const secondAck = await ackArtifact(rig, sid, byNameListed.get("report.xlsx.preview.pdf")!.artifact_id, TENANT_A);
    assert.equal(secondAck.status, 201, secondAck.text);

    const released = rig.daemon.getState(sid, principal)!;
    assert.equal(released.status, "done", "acking both of the pair releases done");
    assert.deepEqual(released.artifacts, []);
    assert.deepEqual(await listArtifacts(rig, sid, TENANT_A), []);
    assert.equal(eventsOfType(rig, TENANT_A, sid, "session.artifact_acked").length, 2);
  } finally {
    await rig.close();
    rmSync(rig.dataDir, { recursive: true, force: true });
    rmSync(previewRoot, { recursive: true, force: true });
  }
});
