// CAC-95: outbox sweep capture helpers, fold, and daemon settle
// wiring. Unit tests run the real guest commands through a
// LocalExecChannel over a temp dir; failure injection wraps that
// channel. Integration tests drive a real Daemon on the local
// provider and stop the session.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalExecChannel, type ExecChannel } from "../src/channel.js";
import {
  captureSessionArtifacts,
  mimeTypeForFilename,
} from "../src/artifact-capture.js";
import { SESSION_OUTBOX_DIR } from "../src/artifact-outbox.js";
import { applySessionEvent, materializeSession, type SessionFoldAcc } from "../src/fold-cache.js";
import { Daemon } from "../src/daemon.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { tenantPrincipal } from "../src/principal.js";
import type { ExecResult, SessionState } from "../src/types.js";
import { captureStderr } from "./helpers/capture-stderr.js";
import { alwaysOpenLedgerGate } from "./helpers/usage-ledger.js";

const TENANT = "tenant-a";

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeGuest(): { dir: string; channel: LocalExecChannel; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "cac-artifact-guest-"));
  return {
    dir,
    channel: new LocalExecChannel(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Wrap a real channel, letting a handler short-circuit chosen commands. */
class InterceptChannel implements ExecChannel {
  constructor(
    readonly workdir: string,
    private inner: ExecChannel,
    private handler: (command: string) => ExecResult | null,
  ) {}
  run(command: string, opts?: { input?: string; timeout_ms?: number; signal?: AbortSignal }): Promise<ExecResult> {
    const override = this.handler(command);
    return override ? Promise.resolve(override) : this.inner.run(command, opts);
  }
}

void test("captureSessionArtifacts: recursive listing keeps spaces, relative names, and byte-identical content", async () => {
  const guest = makeGuest();
  try {
    const text = Buffer.from("quarterly report body\n", "utf8");
    const binary = Buffer.from([0x00, 0xff, 0xfe, 0x41, 0x00, 0x7f, 0x80, 0x42]);
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR, "sub dir"), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "sub dir", "report final.txt"), text);
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "raw bytes.bin"), binary);
    writeFileSync(join(guest.dir, "outside.txt"), "never captured\n");

    const artifacts = await captureSessionArtifacts(guest.channel);
    assert.deepEqual(
      artifacts.map((a) => a.filename),
      ["raw bytes.bin", "sub dir/report final.txt"],
      "recursive relative filenames, sorted",
    );
    const byName = new Map(artifacts.map((a) => [a.filename, a]));
    const report = byName.get("sub dir/report final.txt")!;
    assert.deepEqual(Buffer.from(report.content_base64, "base64"), text);
    assert.equal(report.sha256, sha256Hex(text));
    assert.equal(report.size, text.length);
    assert.equal(report.mime, "text/plain");
    assert.match(report.artifact_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const raw = byName.get("raw bytes.bin")!;
    assert.deepEqual(Buffer.from(raw.content_base64, "base64"), binary, "binary bytes survive byte-identical");
    assert.equal(raw.sha256, sha256Hex(binary));
    assert.equal(raw.mime, "application/octet-stream");
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: chunked reads reassemble across chunks, including an exact multiple", async () => {
  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    const twenty = Buffer.from("0123456789abcdefghij", "utf8");
    const sixteen = Buffer.from("0123456789abcdef", "utf8");
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "twenty.txt"), twenty);
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "sixteen.txt"), sixteen);
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "empty.txt"), Buffer.alloc(0));

    const artifacts = await captureSessionArtifacts(guest.channel, { chunkBytes: 8 });
    const byName = new Map(artifacts.map((a) => [a.filename, a]));
    assert.deepEqual(Buffer.from(byName.get("twenty.txt")!.content_base64, "base64"), twenty);
    assert.deepEqual(
      Buffer.from(byName.get("sixteen.txt")!.content_base64, "base64"),
      sixteen,
      "exact chunk multiple ends on the empty chunk",
    );
    const empty = byName.get("empty.txt")!;
    assert.equal(empty.size, 0);
    assert.equal(empty.content_base64, "");
    assert.equal(empty.sha256, sha256Hex(Buffer.alloc(0)));
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: missing and empty outbox are clean no-ops", async () => {
  const guest = makeGuest();
  try {
    assert.deepEqual(await captureSessionArtifacts(guest.channel), [], "missing outbox captures nothing");
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    assert.deepEqual(await captureSessionArtifacts(guest.channel), [], "empty outbox captures nothing");
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: a symlink inside the outbox is never followed outside it", async () => {
  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, "secret-outside.txt"), "outside the outbox\n");
    symlinkSync(join(guest.dir, "secret-outside.txt"), join(guest.dir, SESSION_OUTBOX_DIR, "linked.txt"));
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "kept.txt"), "kept\n");

    const artifacts = await captureSessionArtifacts(guest.channel);
    assert.deepEqual(artifacts.map((a) => a.filename), ["kept.txt"]);
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: an invalid chunk size captures nothing", async () => {
  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "kept.txt"), "kept\n");
    assert.deepEqual(await captureSessionArtifacts(guest.channel, { chunkBytes: 0 }), []);
    assert.deepEqual(await captureSessionArtifacts(guest.channel, { chunkBytes: 100_000 }), [], "not a dd-block multiple");
  } finally {
    guest.cleanup();
  }
});

void test("mimeTypeForFilename: extension map with octet-stream fallback", () => {
  assert.equal(mimeTypeForFilename("notes.txt"), "text/plain");
  assert.equal(mimeTypeForFilename("dir/Report.PDF"), "application/pdf");
  assert.equal(mimeTypeForFilename("photo.JPEG"), "image/jpeg");
  assert.equal(mimeTypeForFilename("data.json"), "application/json");
  assert.equal(mimeTypeForFilename("archive.tar.gz"), "application/gzip");
  assert.equal(mimeTypeForFilename("no-extension"), "application/octet-stream");
  assert.equal(mimeTypeForFilename(".hidden"), "application/octet-stream");
  assert.equal(mimeTypeForFilename("mystery.xyz"), "application/octet-stream");
});

void test("captureSessionArtifacts: hash mismatch skips only that file and diagnoses on stderr", async () => {
  const guest = makeGuest();
  const lines: string[] = [];
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "bad.txt"), "bad bytes\n");
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "good.txt"), "good bytes\n");
    const channel = new InterceptChannel(guest.dir, guest.channel, (command) =>
      command.startsWith("sha256sum") && command.includes("bad.txt")
        ? { stdout: `${"0".repeat(64)}  ${SESSION_OUTBOX_DIR}/bad.txt\n`, stderr: "", exit_code: 0 }
        : null,
    );
    const restore = captureStderr(lines);
    let artifacts;
    try {
      artifacts = await captureSessionArtifacts(channel, { sessionId: "sess-hash" });
    } finally {
      restore();
    }
    assert.deepEqual(artifacts.map((a) => a.filename), ["good.txt"], "mismatched file skipped, sweep continues");
    assert.ok(
      lines.some((l) => l.includes("skipped") && l.includes("bad.txt") && l.includes("hash mismatch")),
      `stderr diagnoses the skip: ${lines.join(" | ")}`,
    );
    assert.ok(lines.some((l) => l.includes("sess-hash")), "diagnostic carries the session id");
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: a mid-read failure skips only that file", async () => {
  const guest = makeGuest();
  const lines: string[] = [];
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "broken.txt"), "broken bytes\n");
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "fine.txt"), "fine bytes\n");
    const channel = new InterceptChannel(guest.dir, guest.channel, (command) =>
      command.includes("dd if=") && command.includes("broken.txt")
        ? { stdout: "", stderr: "dd: cannot read", exit_code: 1 }
        : null,
    );
    const restore = captureStderr(lines);
    let artifacts;
    try {
      artifacts = await captureSessionArtifacts(channel, { sessionId: "sess-read" });
    } finally {
      restore();
    }
    assert.deepEqual(artifacts.map((a) => a.filename), ["fine.txt"]);
    assert.ok(lines.some((l) => l.includes("skipped") && l.includes("broken.txt")), `stderr: ${lines.join(" | ")}`);
  } finally {
    guest.cleanup();
  }
});

void test("fold: artifact_captured folds custody metadata once and ignores malformed payloads", () => {
  const state: SessionState = {
    tenant_id: TENANT,
    session_id: "sess-fold",
    kind: "run",
    status: "running",
    environment: "default",
    project: "default",
    provider: "local",
    title: null,
    created_at: "2026-01-01T00:00:00.000Z",
    last_activity_at: null,
    todos: [],
    messages: [],
    tool_calls: [],
    processes: [],
    intent_notes: [],
    waiting: null,
    completion: null,
    failure: null,
    bootstrap_duration_ms: null,
    bootstrap_stages: null,
    restore_fallback: null,
    diff: null,
    artifacts: [],
    archived: false,
    archived_at: null,
    last_seq: 0,
    event_count: 0,
  };
  const acc: SessionFoldAcc = { state, toolCalls: new Map(), processes: new Map() };
  const sha = "a".repeat(64);
  const ev = (seq: number, payload: Record<string, unknown>) => ({
    tenant_id: TENANT,
    session_id: "sess-fold",
    seq,
    type: "session.artifact_captured" as const,
    ts: "2026-01-01T00:01:00.000Z",
    payload,
  });
  applySessionEvent(acc, ev(1, {
    artifact_id: "art-1",
    filename: "report.txt",
    mime: "text/plain",
    size: 5,
    sha256: sha,
    content_base64: "aGVsbG8=",
  }));
  applySessionEvent(acc, ev(2, {
    artifact_id: "art-1",
    filename: "report.txt",
    mime: "text/plain",
    size: 5,
    sha256: sha,
    content_base64: "aGVsbG8=",
  }));
  applySessionEvent(acc, ev(3, {
    artifact_id: "art-2",
    filename: "bad.txt",
    mime: "text/plain",
    size: 5,
    sha256: "not-a-sha256",
    content_base64: "aGVsbG8=",
  }));
  const folded = materializeSession(acc);
  assert.deepEqual(folded.artifacts, [
    { artifact_id: "art-1", filename: "report.txt", mime: "text/plain", size: 5, sha256: sha },
  ]);
  assert.equal("content_base64" in folded.artifacts[0], false, "fold carries metadata, never custody bytes");
});

function makeDaemon(): { daemon: Daemon; dataDir: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "cac-artifact-daemon-"));
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: new EntitlementGate({
      client: { check: () => Promise.resolve("entitled") } satisfies EntitlementClient,
    }),
    usageLedgerGate: alwaysOpenLedgerGate(),
  });
  daemon.start();
  return { daemon, dataDir };
}

void test("daemon stop sweeps the outbox into custody events and the fold; outside files stay out", { timeout: 120_000 }, async () => {
  const { daemon, dataDir } = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    const created = await daemon.createSession({ environment: "default", principal });
    const sid = created.session_id;
    assert.equal(created.status, "running");
    const agent = daemon.agentFor(sid, principal);
    const reportBytes = Buffer.from("deliverable report\n", "utf8");
    const binaryBytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x10, 0x42]);
    await agent.write("outbox/sub dir/report final.txt", reportBytes.toString("utf8"));
    await agent.exec(`printf '%s' '${binaryBytes.toString("base64")}' | base64 -d > 'outbox/raw bytes.bin'`);
    await agent.write("scratch.txt", "not a deliverable\n");
    await daemon.flushEvents();

    await daemon.completeSession(sid, principal, "work done");
    const atComplete = daemon.store
      .getEvents(TENANT, sid)
      .filter((e) => e.type === "session.artifact_captured");
    assert.equal(atComplete.length, 0, "complete does not sweep; only teardown does");

    await daemon.stopSession(sid, principal);
    const events = daemon.store.getEvents(TENANT, sid);
    const captured = events.filter((e) => e.type === "session.artifact_captured");
    assert.equal(captured.length, 2, "one custody event per outbox artifact");
    assert.ok(captured.every((e) => e.tenant_id === TENANT), "tenant_id from the session record");
    const byName = new Map(captured.map((e) => [String(e.payload.filename), e.payload]));
    const report = byName.get("sub dir/report final.txt")!;
    assert.deepEqual(Buffer.from(String(report.content_base64), "base64"), reportBytes, "inside file byte-identical");
    assert.equal(report.sha256, sha256Hex(reportBytes));
    assert.equal(report.size, reportBytes.length);
    assert.equal(report.mime, "text/plain");
    assert.match(String(report.artifact_id), /^[0-9a-f-]{36}$/);
    const raw = byName.get("raw bytes.bin")!;
    assert.deepEqual(Buffer.from(String(raw.content_base64), "base64"), binaryBytes, "binary deliverable byte-identical");
    assert.equal(raw.sha256, sha256Hex(binaryBytes));
    assert.equal(
      events.some((e) => JSON.stringify(e.payload).includes("not a deliverable")),
      false,
      "the outside-outbox file is never captured",
    );

    const state = daemon.getState(sid, principal)!;
    assert.deepEqual(
      state.artifacts.map((a) => a.filename),
      ["raw bytes.bin", "sub dir/report final.txt"],
      "fold accumulates custody metadata in capture order",
    );
    assert.equal(state.artifacts[1].sha256, sha256Hex(reportBytes));
    assert.equal(state.artifacts[1].size, reportBytes.length);
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("daemon stop with an empty outbox is a clean no-op", { timeout: 120_000 }, async () => {
  const { daemon, dataDir } = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    const created = await daemon.createSession({ environment: "default", principal });
    await daemon.stopSession(created.session_id, principal);
    const events = daemon.store.getEvents(TENANT, created.session_id);
    assert.equal(events.filter((e) => e.type === "session.artifact_captured").length, 0);
    assert.equal(daemon.getState(created.session_id, principal)!.status, "stopped");
    assert.deepEqual(daemon.getState(created.session_id, principal)!.artifacts, []);
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("setup sessions never sweep the outbox at stop", { timeout: 120_000 }, async () => {
  const { daemon, dataDir } = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    const setup = await daemon.startSetupSession({ environment: "sweep-setup-env", principal });
    await daemon.agentFor(setup.session_id, principal).write("outbox/setup-file.txt", "setup deliverable\n");
    await daemon.flushEvents();
    await daemon.stopSession(setup.session_id, principal);
    const events = daemon.store.getEvents(TENANT, setup.session_id);
    assert.equal(
      events.filter((e) => e.type === "session.artifact_captured").length,
      0,
      "setup teardown captures no artifacts",
    );
  } finally {
    await daemon.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
