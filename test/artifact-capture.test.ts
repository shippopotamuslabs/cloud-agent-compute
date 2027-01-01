// CAC-95: outbox sweep capture helpers, fold, and daemon settle
// wiring. Unit tests run the real guest commands through a
// LocalExecChannel over a temp dir; failure injection wraps that
// channel. Integration tests drive a real Daemon on the local
// provider and stop the session.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalExecChannel, type ExecChannel } from "../src/channel.js";
import {
  assembleCapturedArtifacts,
  captureSessionArtifacts,
  mimeTypeForFilename,
  type CapturedArtifact,
} from "../src/artifact-capture.js";
import { MAX_MESSAGE_BYTES } from "../src/cf-broker.js";
import { SESSION_OUTBOX_DIR } from "../src/artifact-outbox.js";
import { applySessionEvent, materializeSession, type SessionFoldAcc } from "../src/fold-cache.js";
import { Daemon } from "../src/daemon.js";
import { EntitlementGate, type EntitlementClient } from "../src/entitlement.js";
import { tenantPrincipal } from "../src/principal.js";
import type { ExecResult, SessionEvent, SessionState } from "../src/types.js";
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

/** Reassemble one artifact's part records into the file bytes. */
function reassembleParts(parts: CapturedArtifact[]): Buffer {
  return Buffer.concat(
    [...parts].sort((a, b) => a.part_index - b.part_index).map((p) => Buffer.from(p.content_base64, "base64")),
  );
}

/** Group part records by filename, preserving capture order. */
function partsByFilename(parts: CapturedArtifact[]): Map<string, CapturedArtifact[]> {
  const byName = new Map<string, CapturedArtifact[]>();
  for (const part of parts) {
    const list = byName.get(part.filename) ?? [];
    list.push(part);
    byName.set(part.filename, list);
  }
  return byName;
}

type CaptureTestOpts = {
  sessionId?: string;
  chunkBytes?: number;
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  timeoutMs?: number;
};

/** Run a capture and collect every file's parts in callback order. */
async function collectArtifacts(
  channel: ExecChannel,
  opts?: CaptureTestOpts,
): Promise<{ parts: CapturedArtifact[]; listing: string; failures: number }> {
  const parts: CapturedArtifact[] = [];
  const result = await captureSessionArtifacts(channel, {
    ...opts,
    onFile: (fileParts) => {
      parts.push(...fileParts);
      return fileParts[0]?.size ?? 0;
    },
  });
  return { parts, listing: result.listing, failures: result.failures };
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

    const { parts: artifacts, listing } = await collectArtifacts(guest.channel);
    assert.equal(listing, "ok");
    assert.deepEqual(
      artifacts.map((a) => a.filename),
      ["raw bytes.bin", "sub dir/report final.txt"],
      "recursive relative filenames, sorted",
    );
    const byName = new Map(artifacts.map((a) => [a.filename, a]));
    const report = byName.get("sub dir/report final.txt")!;
    assert.equal(report.part_index, 0);
    assert.equal(report.part_count, 1, "a small file rides one custody part");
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

    const { parts: artifacts } = await collectArtifacts(guest.channel, { chunkBytes: 8 });
    const byName = partsByFilename(artifacts);

    const twentyParts = byName.get("twenty.txt")!;
    assert.deepEqual(twentyParts.map((p) => p.part_index), [0, 1, 2]);
    assert.ok(twentyParts.every((p) => p.part_count === 3), "every part carries the total part count");
    assert.ok(twentyParts.every((p) => p.artifact_id === twentyParts[0].artifact_id), "parts share one artifact_id");
    assert.ok(twentyParts.every((p) => p.size === twenty.length && p.sha256 === sha256Hex(twenty)), "parts carry total size and hash");
    assert.deepEqual(reassembleParts(twentyParts), twenty);

    const sixteenParts = byName.get("sixteen.txt")!;
    assert.deepEqual(sixteenParts.map((p) => p.part_index), [0, 1], "exact chunk multiple drops the empty EOF probe");
    assert.deepEqual(reassembleParts(sixteenParts), sixteen);

    const emptyParts = byName.get("empty.txt")!;
    assert.equal(emptyParts.length, 1, "an empty file still rides one part");
    assert.equal(emptyParts[0].part_count, 1);
    assert.equal(emptyParts[0].content_base64, "");
    assert.equal(emptyParts[0].size, 0);
    assert.equal(emptyParts[0].sha256, sha256Hex(Buffer.alloc(0)));
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: missing and empty outbox are clean no-ops", async () => {
  const guest = makeGuest();
  try {
    const missing = await collectArtifacts(guest.channel);
    assert.deepEqual(missing.parts, [], "missing outbox captures nothing");
    assert.equal(missing.listing, "missing");
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    const empty = await collectArtifacts(guest.channel);
    assert.deepEqual(empty.parts, [], "empty outbox captures nothing");
    assert.equal(empty.listing, "ok");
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

    const { parts: artifacts } = await collectArtifacts(guest.channel);
    assert.deepEqual(artifacts.map((a) => a.filename), ["kept.txt"]);
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: a symlinked outbox root and a symlinked subdir capture nothing extra", async () => {
  const rootGuest = makeGuest();
  try {
    mkdirSync(join(rootGuest.dir, "elsewhere"), { recursive: true });
    writeFileSync(join(rootGuest.dir, "elsewhere", "hidden.txt"), "not in an outbox\n");
    symlinkSync(join(rootGuest.dir, "elsewhere"), join(rootGuest.dir, SESSION_OUTBOX_DIR));
    const rooted = await collectArtifacts(rootGuest.channel);
    assert.deepEqual(rooted.parts, [], "find -P never descends a symlinked outbox root");
  } finally {
    rootGuest.cleanup();
  }

  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR, "real"), { recursive: true });
    mkdirSync(join(guest.dir, "outside-dir"), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "real", "kept.txt"), "kept\n");
    writeFileSync(join(guest.dir, "outside-dir", "sneaky.txt"), "outside\n");
    symlinkSync(join(guest.dir, "outside-dir"), join(guest.dir, SESSION_OUTBOX_DIR, "linked-dir"));
    const { parts } = await collectArtifacts(guest.channel);
    assert.deepEqual(parts.map((a) => a.filename), ["real/kept.txt"], "a symlinked subdir is never descended");
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: a hardlinked outside file is not captured", async () => {
  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, "outside.txt"), "outside content\n");
    linkSync(join(guest.dir, "outside.txt"), join(guest.dir, SESSION_OUTBOX_DIR, "hardlinked.txt"));
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "kept.txt"), "kept\n");

    const { parts } = await collectArtifacts(guest.channel);
    assert.deepEqual(
      parts.map((a) => a.filename),
      ["kept.txt"],
      "multi-link files skip: an outside inode linked in must not ride custody",
    );
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: invalid listing entries are diagnosed once with a count, not silently skipped", async () => {
  const guest = makeGuest();
  const lines: string[] = [];
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "back\\slash.txt"), "bad name\n");
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "kept.txt"), "kept\n");
    const restore = captureStderr(lines);
    let result;
    try {
      result = await collectArtifacts(guest.channel, { sessionId: "sess-invalid-name" });
    } finally {
      restore();
    }
    assert.deepEqual(result.parts.map((a) => a.filename), ["kept.txt"]);
    const diagLines = lines.filter((l) => l.includes("invalid filenames"));
    assert.equal(diagLines.length, 1, `exactly one diagnostic line: ${lines.join(" | ")}`);
    assert.match(diagLines[0], /skipped 1 outbox entries/);
    assert.ok(diagLines[0].includes("session artifact capture failed"), "unified diagnostic term");
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: a listing error reports failed, distinct from missing", async () => {
  const guest = makeGuest();
  try {
    const channel = new InterceptChannel(guest.dir, guest.channel, (command) =>
      command.startsWith("test -d")
        ? { stdout: "", stderr: "test: error", exit_code: 2 }
        : null,
    );
    const failed = await collectArtifacts(channel);
    assert.equal(failed.listing, "failed");
    assert.deepEqual(failed.parts, []);
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: an invalid chunk size captures nothing", async () => {
  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "kept.txt"), "kept\n");
    assert.deepEqual((await collectArtifacts(guest.channel, { chunkBytes: 0 })).parts, []);
    assert.deepEqual((await collectArtifacts(guest.channel, { chunkBytes: 100_000 })).parts, [], "not a dd-block multiple");
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: bounds drop excess files and bytes with diagnostics", async () => {
  const guest = makeGuest();
  const lines: string[] = [];
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "twenty.txt"), "0123456789abcdefghij");
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "sixteen.txt"), "0123456789abcdef");
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "tiny.txt"), "tiny");
    const restore = captureStderr(lines);
    try {
      const { parts: overFile } = await collectArtifacts(guest.channel, { chunkBytes: 8, maxFileBytes: 10, sessionId: "sess-cap" });
      assert.deepEqual([...new Set(overFile.map((a) => a.filename))], ["tiny.txt"], "oversize files skip, small files ride");
      const { parts: capped } = await collectArtifacts(guest.channel, { chunkBytes: 8, maxTotalBytes: 16, sessionId: "sess-cap" });
      assert.deepEqual(
        [...new Set(capped.map((a) => a.filename))],
        ["sixteen.txt"],
        "total cap keeps the first files in sorted order (16 of 16 bytes)",
      );
      const fewFilesResult = await collectArtifacts(guest.channel, { maxFiles: 2, sessionId: "sess-cap" });
      const fewFiles = fewFilesResult.parts;
      assert.equal(fewFilesResult.failures, 1, "the sliced-off file counts as a capture failure");
      assert.deepEqual(
        [...new Set(fewFiles.map((a) => a.filename))],
        ["sixteen.txt", "tiny.txt"],
        "file cap keeps the first files in sorted order",
      );
    } finally {
      restore();
    }
    assert.ok(lines.some((l) => l.includes("capture cap")), `per-file cap diagnosed: ${lines.join(" | ")}`);
    assert.ok(lines.some((l) => l.includes("total capture cap")), `total cap diagnosed: ${lines.join(" | ")}`);
    assert.ok(lines.some((l) => l.includes("capturing the first")), `file cap diagnosed: ${lines.join(" | ")}`);
  } finally {
    guest.cleanup();
  }
});

void test("captureSessionArtifacts: invalid bounds capture nothing", async () => {
  const guest = makeGuest();
  try {
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, "kept.txt"), "kept\n");
    for (const opts of [{ timeoutMs: 0 }, { maxFiles: 0 }, { maxFileBytes: -1 }, { maxTotalBytes: 1.5 }]) {
      assert.deepEqual((await collectArtifacts(guest.channel, opts)).parts, [], JSON.stringify(opts));
    }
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
  assert.equal(
    mimeTypeForFilename("report.docx"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.equal(
    mimeTypeForFilename("ledger.xlsx"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  assert.equal(
    mimeTypeForFilename("deck.pptx"),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  );
  assert.equal(mimeTypeForFilename("notes.odt"), "application/vnd.oasis.opendocument.text");
  assert.equal(mimeTypeForFilename("data.ods"), "application/vnd.oasis.opendocument.spreadsheet");
  assert.equal(mimeTypeForFilename("slides.odp"), "application/vnd.oasis.opendocument.presentation");
  assert.equal(mimeTypeForFilename("letter.rtf"), "application/rtf");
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
      const captured = await collectArtifacts(channel, { sessionId: "sess-hash" });
      artifacts = captured.parts;
      assert.equal(captured.failures, 1, "the skipped file counts as a capture failure");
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
      artifacts = (await collectArtifacts(channel, { sessionId: "sess-read" })).parts;
    } finally {
      restore();
    }
    assert.deepEqual(artifacts.map((a) => a.filename), ["fine.txt"]);
    assert.ok(lines.some((l) => l.includes("skipped") && l.includes("broken.txt")), `stderr: ${lines.join(" | ")}`);
  } finally {
    guest.cleanup();
  }
});

function makeFoldAcc(): SessionFoldAcc {
  const state: SessionState = {
    tenant_id: TENANT,
    session_id: "sess-fold",
    kind: "run",
    status: "running",
    environment: "default",
    project: "default",
    provider: "local",
    title: null,
    branch: null,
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
  return {
    state,
    toolCalls: new Map(),
    processes: new Map(),
    artifactParts: new Map(),
    ackedArtifactIds: new Set<string>(),
    terminalOutcome: null,
  };
}

function partPayload(
  artifactId: string,
  partIndex: number,
  partCount: number,
  bytes: Buffer,
  meta: { filename?: string; mime?: string; size?: number; sha256?: string },
): Record<string, unknown> {
  return {
    artifact_id: artifactId,
    filename: meta.filename ?? "report.txt",
    mime: meta.mime ?? "text/plain",
    size: meta.size ?? 10,
    sha256: meta.sha256 ?? sha256Hex(Buffer.from("abcdefghij", "utf8")),
    part_index: partIndex,
    part_count: partCount,
    content_base64: bytes.toString("base64"),
  };
}

function applyPart(acc: SessionFoldAcc, seq: number, payload: Record<string, unknown>): void {
  applySessionEvent(acc, {
    tenant_id: TENANT,
    session_id: "sess-fold",
    seq,
    type: "session.artifact_captured" as const,
    ts: "2026-01-01T00:01:00.000Z",
    payload,
  });
}

void test("fold: parts assemble out of order and appear only when every part lands", () => {
  const acc = makeFoldAcc();
  const sha = sha256Hex(Buffer.from("abcdefghij", "utf8"));
  applyPart(acc, 1, partPayload("art-1", 1, 3, Buffer.from("defg", "utf8"), {}));
  applyPart(acc, 2, partPayload("art-1", 2, 3, Buffer.from("hij", "utf8"), {}));
  assert.deepEqual(materializeSession(acc).artifacts, [], "missing part 0 keeps the artifact off the list");
  applyPart(acc, 3, partPayload("art-1", 0, 3, Buffer.from("abc", "utf8"), {}));
  const folded = materializeSession(acc);
  assert.deepEqual(folded.artifacts, [
    { artifact_id: "art-1", filename: "report.txt", mime: "text/plain", size: 10, sha256: sha },
  ]);
  assert.equal("content_base64" in folded.artifacts[0], false, "fold carries metadata, never custody bytes");
  assert.deepEqual(materializeSession(acc).artifacts, folded.artifacts, "rematerializing never duplicates");
});

void test("fold: a duplicate part delivery is idempotent", () => {
  const acc = makeFoldAcc();
  applyPart(acc, 1, partPayload("art-1", 0, 3, Buffer.from("abc", "utf8"), {}));
  applyPart(acc, 2, partPayload("art-1", 0, 3, Buffer.from("XYZ", "utf8"), {}));
  applyPart(acc, 3, partPayload("art-1", 1, 3, Buffer.from("defg", "utf8"), {}));
  applyPart(acc, 4, partPayload("art-1", 2, 3, Buffer.from("hij", "utf8"), {}));
  applyPart(acc, 5, partPayload("art-1", 2, 3, Buffer.from("hij", "utf8"), {}));
  applyPart(acc, 6, { ...partPayload("art-1", 1, 3, Buffer.from("defg", "utf8"), {}), content_base64: "####" });
  const folded = materializeSession(acc);
  assert.equal(folded.artifacts.length, 1, "duplicate deliveries fold one artifact");
  assert.equal(folded.artifacts[0].artifact_id, "art-1");
});

void test("fold: wrong-sha256 field still materializes (no total hashing), length mismatch and non-canonical parts do not", () => {
  // Round 3 presence-plus-shape: the fold checks canonical
  // base64 and decoded length sums, but computes no total hash.
  // A complete-shape artifact with a wrong SHA-256 field still
  // materializes here; the assembler tests below prove custody
  // readers reject it at dedupe and download.
  const wrongShaAcc = makeFoldAcc();
  const wrongSha = sha256Hex(Buffer.from("other content", "utf8"));
  applyPart(wrongShaAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), { sha256: wrongSha }));
  assert.equal(materializeSession(wrongShaAcc).artifacts.length, 1, "fold computes no total hash");

  const wrongSizeAcc = makeFoldAcc();
  applyPart(wrongSizeAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), { size: 999 }));
  assert.deepEqual(materializeSession(wrongSizeAcc).artifacts, [], "decoded lengths must sum to size");

  const nonCanonicalAcc = makeFoldAcc();
  applyPart(nonCanonicalAcc, 1, {
    ...partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}),
    content_base64: "####",
  });
  assert.deepEqual(materializeSession(nonCanonicalAcc).artifacts, [], "non-canonical base64 never materializes");

  const malformedAcc = makeFoldAcc();
  applyPart(malformedAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), { sha256: "not-a-sha256" }));
  const noPartIndex = partPayload("art-2", 0, 1, Buffer.from("abcdefghij", "utf8"), {});
  delete noPartIndex.part_index;
  applyPart(malformedAcc, 2, noPartIndex);
  applyPart(malformedAcc, 3, partPayload("art-3", 0, 1, Buffer.from("abcdefghij", "utf8"), { filename: "../escape.txt" }));
  assert.deepEqual(materializeSession(malformedAcc).artifacts, [], "malformed payloads fold no part");

  const inconsistentAcc = makeFoldAcc();
  applyPart(inconsistentAcc, 1, partPayload("art-1", 0, 2, Buffer.from("abcde", "utf8"), {}));
  applyPart(inconsistentAcc, 2, partPayload("art-1", 1, 2, Buffer.from("fghij", "utf8"), { size: 999 }));
  assert.deepEqual(materializeSession(inconsistentAcc).artifacts, [], "inconsistent metadata never materializes");
});

void test("fold: an empty file appears and a second complete copy folds once (latest wins)", () => {
  const acc = makeFoldAcc();
  const emptySha = sha256Hex(Buffer.alloc(0));
  applyPart(acc, 1, partPayload("art-empty", 0, 1, Buffer.alloc(0), {
    filename: "empty.txt",
    size: 0,
    sha256: emptySha,
  }));
  const helloSha = sha256Hex(Buffer.from("hello", "utf8"));
  applyPart(acc, 2, partPayload("art-1", 0, 1, Buffer.from("hello", "utf8"), { size: 5, sha256: helloSha }));
  applyPart(acc, 3, partPayload("art-2", 0, 1, Buffer.from("hello", "utf8"), { size: 5, sha256: helloSha }));
  const folded = materializeSession(acc);
  assert.deepEqual(folded.artifacts, [
    { artifact_id: "art-empty", filename: "empty.txt", mime: "text/plain", size: 0, sha256: emptySha },
    { artifact_id: "art-2", filename: "report.txt", mime: "text/plain", size: 5, sha256: helloSha },
  ]);
});

void test("fold: two complete captures of one filename fold to the later one, regardless of sha", () => {
  const acc = makeFoldAcc();
  const v1Sha = sha256Hex(Buffer.from("hello", "utf8"));
  const v2Content = Buffer.from("world!", "utf8");
  const v2Sha = sha256Hex(v2Content);
  applyPart(acc, 1, partPayload("art-v1", 0, 1, Buffer.from("hello", "utf8"), { size: 5, sha256: v1Sha }));
  applyPart(acc, 2, partPayload("art-v2", 0, 1, v2Content, { size: v2Content.length, sha256: v2Sha }));
  const folded = materializeSession(acc);
  assert.deepEqual(folded.artifacts, [
    { artifact_id: "art-v2", filename: "report.txt", mime: "text/plain", size: v2Content.length, sha256: v2Sha },
  ]);
});

function applyFoldEvent(acc: SessionFoldAcc, seq: number, type: string, payload: Record<string, unknown>): void {
  applySessionEvent(acc, {
    tenant_id: TENANT,
    session_id: "sess-fold",
    seq,
    type: type as SessionEvent["type"],
    ts: "2026-01-01T00:01:00.000Z",
    payload,
  });
}

void test("fold CAC-97: completed with a pending artifact holds completing until the ack releases done", () => {
  const acc = makeFoldAcc();
  applyPart(acc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}));
  assert.equal(materializeSession(acc).status, "running", "capture alone does not hold a live session");
  applyFoldEvent(acc, 2, "session.completed", { summary: "work done" });
  const held = materializeSession(acc);
  assert.equal(held.status, "completing", "terminal outcome plus pending custody holds completing");
  assert.equal(held.completion?.summary, "work done", "completion info survives the hold");
  applyFoldEvent(acc, 3, "session.artifact_acked", { artifact_id: "art-1" });
  const released = materializeSession(acc);
  assert.equal(released.status, "done", "the ack that empties custody releases to done in the same step");
  assert.deepEqual(released.artifacts, []);
});

void test("fold CAC-97: failed and stopped outcomes hold completing and release to their own outcome", () => {
  const failedAcc = makeFoldAcc();
  applyPart(failedAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}));
  applyFoldEvent(failedAcc, 2, "session.failed", { error: "boom" });
  assert.equal(materializeSession(failedAcc).status, "completing");
  assert.equal(materializeSession(failedAcc).failure?.error, "boom", "failure info survives the hold");
  applyFoldEvent(failedAcc, 3, "session.artifact_acked", { artifact_id: "art-1" });
  assert.equal(materializeSession(failedAcc).status, "failed");

  const stoppedAcc = makeFoldAcc();
  applyPart(stoppedAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}));
  applyFoldEvent(stoppedAcc, 2, "session.state_changed", { status: "stopped" });
  assert.equal(materializeSession(stoppedAcc).status, "completing", "stopped outcome holds the same way");
  applyFoldEvent(stoppedAcc, 3, "session.artifact_acked", { artifact_id: "art-1" });
  assert.equal(materializeSession(stoppedAcc).status, "stopped");
});

void test("fold CAC-97: a capture landing after the terminal event flips done to completing", () => {
  const acc = makeFoldAcc();
  applyFoldEvent(acc, 1, "session.completed", { summary: "work done" });
  assert.equal(materializeSession(acc).status, "done", "no artifacts yet: terminal immediately");
  // The normal complete-time sweep order (CAC-95): the completed
  // event lands first, then the custody parts arrive.
  applyPart(acc, 2, partPayload("art-1", 0, 2, Buffer.from("abcde", "utf8"), {}));
  assert.equal(materializeSession(acc).status, "done", "a partial artifact does not hold yet");
  applyPart(acc, 3, partPayload("art-1", 1, 2, Buffer.from("fghij", "utf8"), {}));
  assert.equal(materializeSession(acc).status, "completing", "the completing part flips done to completing");
  applyFoldEvent(acc, 4, "session.artifact_acked", { artifact_id: "art-1" });
  assert.equal(materializeSession(acc).status, "done");
});

void test("fold CAC-97: no artifacts means terminal immediately, and an unknown ack is a no-op", () => {
  const acc = makeFoldAcc();
  applyFoldEvent(acc, 1, "session.completed", { summary: "work done" });
  assert.equal(materializeSession(acc).status, "done");
  applyFoldEvent(acc, 2, "session.artifact_acked", { artifact_id: "never-captured" });
  assert.equal(materializeSession(acc).status, "done", "acking an unknown id changes nothing");
  assert.deepEqual(materializeSession(acc).artifacts, []);

  const heldAcc = makeFoldAcc();
  applyPart(heldAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}));
  applyFoldEvent(heldAcc, 2, "session.completed", { summary: "work done" });
  applyFoldEvent(heldAcc, 3, "session.artifact_acked", { artifact_id: "never-captured" });
  const held = materializeSession(heldAcc);
  assert.equal(held.status, "completing", "an unknown ack does not release the hold");
  assert.equal(held.artifacts.length, 1, "the pending artifact stays listed");
});

void test("fold CAC-97: teardown stopped after done stays held for done, and the last of two acks releases", () => {
  const acc = makeFoldAcc();
  applyPart(acc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), { filename: "one.txt" }));
  applyPart(acc, 2, partPayload("art-2", 0, 1, Buffer.from("abcdefghij", "utf8"), { filename: "two.txt" }));
  applyFoldEvent(acc, 3, "session.completed", { summary: "work done" });
  assert.equal(materializeSession(acc).status, "completing");
  applyFoldEvent(acc, 4, "session.state_changed", { status: "stopped" });
  assert.equal(materializeSession(acc).status, "completing", "teardown stopped never erases the held done outcome");
  applyFoldEvent(acc, 5, "session.artifact_acked", { artifact_id: "art-1" });
  assert.equal(materializeSession(acc).status, "completing", "one artifact still pending: still held");
  applyFoldEvent(acc, 6, "session.artifact_acked", { artifact_id: "art-2" });
  assert.equal(materializeSession(acc).status, "done", "the final ack releases to done, not stopped");
});

void test("fold CAC-97: session.waiting after a terminal outcome does not resurrect the session", () => {
  const heldAcc = makeFoldAcc();
  applyPart(heldAcc, 1, partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}));
  applyFoldEvent(heldAcc, 2, "session.completed", { summary: "work done" });
  applyFoldEvent(heldAcc, 3, "session.waiting", { question: "late question" });
  const held = materializeSession(heldAcc);
  assert.equal(held.status, "completing", "a late waiting event cannot resurrect a held session");
  assert.equal(held.waiting, null, "no waiting info folds in after the outcome");

  const doneAcc = makeFoldAcc();
  applyFoldEvent(doneAcc, 1, "session.completed", { summary: "work done" });
  applyFoldEvent(doneAcc, 2, "session.waiting", { question: "late question" });
  const done = materializeSession(doneAcc);
  assert.equal(done.status, "done", "a late waiting event cannot resurrect a finished session");
  assert.equal(done.waiting, null);
});

function partEvent(payload: Record<string, unknown>) {
  return { type: "session.artifact_captured", payload };
}

void test("assembler: out-of-order parts complete with bytes, duplicates keep the first delivery", () => {
  const results = assembleCapturedArtifacts([
    partEvent(partPayload("art-1", 1, 3, Buffer.from("defg", "utf8"), {})),
    partEvent(partPayload("art-1", 0, 3, Buffer.from("abc", "utf8"), {})),
    partEvent(partPayload("art-1", 0, 3, Buffer.from("XYZ", "utf8"), {})),
    partEvent(partPayload("art-1", 2, 3, Buffer.from("hij", "utf8"), {})),
  ]);
  assert.equal(results.length, 1);
  const only = results[0];
  assert.equal(only.status, "complete");
  if (only.status === "complete") {
    assert.deepEqual(only.content, Buffer.from("abcdefghij", "utf8"));
    assert.equal(only.filename, "report.txt");
    assert.equal(only.size, 10);
  }
});

void test("assembler: withContent false verifies without retaining bytes", () => {
  const results = assembleCapturedArtifacts(
    [partEvent(partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}))],
    { withContent: false },
  );
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "complete");
  if (results[0].status === "complete") assert.equal(results[0].content, null);
});

void test("assembler: missing parts are incomplete, an empty file completes", () => {
  const results = assembleCapturedArtifacts([
    partEvent(partPayload("art-1", 0, 2, Buffer.from("abcde", "utf8"), {})),
    partEvent(
      partPayload("art-empty", 0, 1, Buffer.alloc(0), {
        filename: "empty.txt",
        size: 0,
        sha256: sha256Hex(Buffer.alloc(0)),
      }),
    ),
  ]);
  assert.deepEqual(results.map((r) => [r.artifact_id, r.status]), [
    ["art-1", "incomplete"],
    ["art-empty", "complete"],
  ]);
  const empty = results[1];
  assert.equal(empty.status, "complete");
  if (empty.status === "complete") assert.equal(empty.content?.length, 0);
});

void test("assembler: inconsistent metadata, hash and size mismatch, and non-canonical bytes are invalid", () => {
  const inconsistent = assembleCapturedArtifacts([
    partEvent(partPayload("art-1", 0, 2, Buffer.from("abcde", "utf8"), {})),
    partEvent(partPayload("art-1", 1, 2, Buffer.from("fghij", "utf8"), { size: 999 })),
  ]);
  assert.equal(inconsistent[0].status, "invalid");
  assert.match((inconsistent[0] as { reason?: string }).reason ?? "", /inconsistent metadata/);

  const wrongSha = assembleCapturedArtifacts([
    partEvent(
      partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {
        sha256: sha256Hex(Buffer.from("other", "utf8")),
      }),
    ),
  ]);
  assert.equal(wrongSha[0].status, "invalid");

  const wrongSize = assembleCapturedArtifacts([
    partEvent(partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), { size: 999 })),
  ]);
  assert.equal(wrongSize[0].status, "invalid");

  const nonCanonical = assembleCapturedArtifacts([
    partEvent({ ...partPayload("art-1", 0, 1, Buffer.from("abcdefghij", "utf8"), {}), content_base64: "####" }),
  ]);
  assert.equal(nonCanonical[0].status, "invalid");
});

void test("assembler: unsafe filenames are invalid; spaces stay legal", () => {
  const bad = ["/abs.txt", "../escape.txt", "a/../b.txt", "a/./b.txt", "a//b.txt", "a\\b.txt", "a\0b.txt", ""];
  for (const [i, filename] of bad.entries()) {
    const results = assembleCapturedArtifacts([
      partEvent(partPayload(`art-${i}`, 0, 1, Buffer.from("x", "utf8"), { filename, size: 1, sha256: sha256Hex(Buffer.from("x", "utf8")) })),
    ]);
    assert.equal(results[0].status, "invalid", JSON.stringify(filename));
  }
  const spaced = assembleCapturedArtifacts([
    partEvent(
      partPayload("art-spaced", 0, 1, Buffer.from("x", "utf8"), {
        filename: "sub dir/report final.txt",
        size: 1,
        sha256: sha256Hex(Buffer.from("x", "utf8")),
      }),
    ),
  ]);
  assert.equal(spaced[0].status, "complete");
});

void test("assembler: latest complete copy wins (exact duplicates included); foreign and unattributable events are ignored", () => {
  const helloSha = sha256Hex(Buffer.from("hello", "utf8"));
  const results = assembleCapturedArtifacts([
    { type: "session.created", payload: { artifact_id: "art-x" } },
    partEvent({ filename: "no-id.txt" }),
    partEvent(partPayload("art-1", 0, 1, Buffer.from("hello", "utf8"), { size: 5, sha256: helloSha })),
    partEvent(partPayload("art-2", 0, 1, Buffer.from("hello", "utf8"), { size: 5, sha256: helloSha })),
  ]);
  assert.deepEqual(results.map((r) => [r.artifact_id, r.status]), [["art-2", "complete"]]);
});

void test("assembler: a later complete version supersedes the earlier one in both content modes", () => {
  const v1 = Buffer.from("hello", "utf8");
  const v2 = Buffer.from("world-younger", "utf8");
  const events = [
    partEvent(partPayload("art-v1", 0, 1, v1, { size: v1.length, sha256: sha256Hex(v1) })),
    partEvent(partPayload("art-v2", 0, 1, v2, { size: v2.length, sha256: sha256Hex(v2) })),
  ];
  const withBytes = assembleCapturedArtifacts(events);
  assert.deepEqual(withBytes.map((r) => [r.artifact_id, r.status]), [["art-v2", "complete"]], "earlier version omitted");
  const only = withBytes[0];
  assert.equal(only.status, "complete");
  if (only.status === "complete") assert.deepEqual(only.content, v2, "later bytes win");

  const withoutBytes = assembleCapturedArtifacts(events, { withContent: false });
  assert.deepEqual(withoutBytes.map((r) => [r.artifact_id, r.status]), [["art-v2", "complete"]]);
  const bare = withoutBytes[0];
  assert.equal(bare.status, "complete");
  if (bare.status === "complete") assert.equal(bare.content, null);
});

void test("size proof: a 320 KiB file rides parts under the broker cap and reassembles to the recorded hash", async () => {
  const guest = makeGuest();
  try {
    const content = Buffer.alloc(320 * 1024);
    for (let i = 0; i < content.length; i++) content[i] = (i * 31 + 7) % 256;
    mkdirSync(join(guest.dir, SESSION_OUTBOX_DIR), { recursive: true });
    const filename = "big deliverable 320k.bin";
    writeFileSync(join(guest.dir, SESSION_OUTBOX_DIR, filename), content);

    const { parts } = await collectArtifacts(guest.channel);
    assert.equal(parts.length, 7, "320 KiB at 48 KiB parts is seven parts");
    assert.deepEqual(parts.map((p) => p.part_index), [0, 1, 2, 3, 4, 5, 6]);
    assert.ok(parts.every((p) => p.part_count === 7 && p.filename === filename));
    assert.ok(parts.every((p) => p.size === content.length && p.sha256 === sha256Hex(content)));

    for (const [i, part] of parts.entries()) {
      const event = {
        tenant_id: TENANT,
        session_id: "sess-big",
        seq: i + 1,
        type: "session.artifact_captured",
        ts: "2026-01-01T00:01:00.000Z",
        payload: {
          artifact_id: part.artifact_id,
          filename: part.filename,
          mime: part.mime,
          size: part.size,
          sha256: part.sha256,
          part_index: part.part_index,
          part_count: part.part_count,
          content_base64: part.content_base64,
        },
      };
      const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
      assert.ok(bytes < MAX_MESSAGE_BYTES, `part ${i} event is ${bytes} bytes, under the ${MAX_MESSAGE_BYTES} cap`);
    }

    const reassembled = reassembleParts(parts);
    assert.deepEqual(reassembled, content, "parts reassemble byte-identical");
    assert.equal(sha256Hex(reassembled), parts[0].sha256, "reassembled content hashes to the recorded sha256");

    const acc = makeFoldAcc();
    for (const [i, part] of parts.entries()) {
      applyPart(acc, i + 1, {
        artifact_id: part.artifact_id,
        filename: part.filename,
        mime: part.mime,
        size: part.size,
        sha256: part.sha256,
        part_index: part.part_index,
        part_count: part.part_count,
        content_base64: part.content_base64,
      });
    }
    const folded = materializeSession(acc);
    assert.equal(folded.artifacts.length, 1, "the folded artifact verifies end to end");
    assert.equal(folded.artifacts[0].sha256, sha256Hex(content));
  } finally {
    guest.cleanup();
  }
});

function makeDaemon(opts?: { dataDir?: string; disableReaper?: boolean }): { daemon: Daemon; dataDir: string } {
  const dataDir = opts?.dataDir ?? mkdtempSync(join(tmpdir(), "cac-artifact-daemon-"));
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
    assert.equal(atComplete.length, 2, "complete sweeps as a safety net while the VM is live");

    await daemon.stopSession(sid, principal);
    const events = daemon.store.getEvents(TENANT, sid);
    const captured = events.filter((e) => e.type === "session.artifact_captured");
    assert.equal(captured.length, 2, "the teardown sweep dedupes against the complete custody from complete");
    assert.ok(
      captured.every((e) => e.payload.part_index === 0 && e.payload.part_count === 1),
      "small files ride a single part",
    );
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
    // CAC-97: the completed outcome is held non-terminal while the
    // swept artifacts remain unacked (teardown stop does not erase it).
    assert.equal(state.status, "completing", "done outcome held while custody stays unacked");
    assert.equal(state.completion?.summary, "work done", "completion info survives the hold");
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

void test("daemon restart sweep: partial custody re-captures whole, complete custody skips", { timeout: 120_000 }, async () => {
  const { daemon: daemon1, dataDir } = makeDaemon();
  const principal = tenantPrincipal(TENANT);
  const contentA = Buffer.alloc(60 * 1024);
  for (let i = 0; i < contentA.length; i++) contentA[i] = (i * 13 + 1) % 256;
  const contentB = Buffer.alloc(60 * 1024);
  for (let i = 0; i < contentB.length; i++) contentB[i] = (i * 7 + 3) % 256;
  let sidA!: string;
  let sidB!: string;
  try {
    const createdA = await daemon1.createSession({ environment: "default", principal });
    sidA = createdA.session_id;
    await daemon1
      .agentFor(sidA, principal)
      .exec(`printf '%s' '${contentA.toString("base64")}' | base64 -d > 'outbox/big-a.bin'`);
    const createdB = await daemon1.createSession({ environment: "default", principal });
    sidB = createdB.session_id;
    await daemon1
      .agentFor(sidB, principal)
      .exec(`printf '%s' '${contentB.toString("base64")}' | base64 -d > 'outbox/big-b.bin'`);
    await daemon1.flushEvents();
  } finally {
    await daemon1.shutdown().catch(() => undefined);
  }

  const { daemon: daemon2 } = makeDaemon({ dataDir, disableReaper: true });
  try {
    const seed = (sessionId: string, payload: Record<string, unknown>): void => {
      daemon2.store.appendEvent({
        tenant_id: TENANT,
        session_id: sessionId,
        seq: daemon2.store.lastSeq(TENANT, sessionId) + 1,
        type: "session.artifact_captured",
        ts: new Date().toISOString(),
        payload,
      });
    };
    const partOf = (content: Buffer, id: string, filename: string, index: number, count: number) => ({
      artifact_id: id,
      filename,
      mime: "application/octet-stream",
      size: content.length,
      sha256: sha256Hex(content),
      part_index: index,
      part_count: count,
      content_base64: content.subarray(index * 48 * 1024, (index + 1) * 48 * 1024).toString("base64"),
    });
    // Session A: only part 0 of 2 is already in custody.
    seed(sidA, partOf(contentA, "partial-a", "big-a.bin", 0, 2));
    // Session B: both parts are already in custody.
    seed(sidB, partOf(contentB, "complete-b", "big-b.bin", 0, 2));
    seed(sidB, partOf(contentB, "complete-b", "big-b.bin", 1, 2));

    await daemon2.stopSessionFromDashboard(sidA, principal);
    await daemon2.stopSessionFromDashboard(sidB, principal);

    const eventsA = daemon2.store.getEvents(TENANT, sidA).filter((e) => e.type === "session.artifact_captured");
    const idsA = new Set(eventsA.map((e) => String(e.payload.artifact_id)));
    assert.ok(idsA.has("partial-a"), "the seeded partial stays on the log");
    const recaptured = eventsA.filter((e) => e.payload.artifact_id !== "partial-a");
    assert.equal(recaptured.length, 2, "partial custody re-captures the whole file");
    assert.equal(new Set(recaptured.map((e) => String(e.payload.artifact_id))).size, 1, "under one new artifact_id");
    const reassembledA = Buffer.concat(
      [...recaptured]
        .sort((x, y) => Number(x.payload.part_index) - Number(y.payload.part_index))
        .map((e) => Buffer.from(String(e.payload.content_base64), "base64")),
    );
    assert.deepEqual(reassembledA, contentA);
    const stateA = daemon2.getState(sidA, principal)!;
    assert.equal(stateA.artifacts.length, 1, "fold keeps the complete copy only");
    assert.equal(stateA.artifacts[0].filename, "big-a.bin");
    assert.equal(stateA.artifacts[0].sha256, sha256Hex(contentA));

    const eventsB = daemon2.store.getEvents(TENANT, sidB).filter((e) => e.type === "session.artifact_captured");
    assert.equal(eventsB.length, 2, "complete custody skips the sweep emit entirely");
    assert.ok(eventsB.every((e) => e.payload.artifact_id === "complete-b"));
    const stateB = daemon2.getState(sidB, principal)!;
    assert.deepEqual(stateB.artifacts.map((a) => a.artifact_id), ["complete-b"]);
  } finally {
    await daemon2.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("CAC-97 restart: completing folds held after a daemon restart and the ack releases it", { timeout: 120_000 }, async () => {
  const { daemon: daemon1, dataDir } = makeDaemon();
  const principal = tenantPrincipal(TENANT);
  let sid!: string;
  let artifactId!: string;
  try {
    const created = await daemon1.createSession({ environment: "default", principal });
    sid = created.session_id;
    await daemon1.agentFor(sid, principal).write("outbox/report.txt", "restart deliverable\n");
    await daemon1.flushEvents();
    await daemon1.completeSession(sid, principal, "work done");
    const held = daemon1.getState(sid, principal)!;
    assert.equal(held.status, "completing", "complete with pending custody holds completing");
    assert.equal(held.artifacts.length, 1);
    artifactId = held.artifacts[0].artifact_id;
  } finally {
    await daemon1.shutdown().catch(() => undefined);
  }

  const { daemon: daemon2 } = makeDaemon({ dataDir, disableReaper: true });
  try {
    const held = daemon2.getState(sid, principal)!;
    assert.equal(held.status, "completing", "a fresh fold after restart reproduces the hold from the log alone");
    assert.deepEqual(held.artifacts.map((a) => a.artifact_id), [artifactId], "custody survives the restart");
    assert.equal(held.completion?.summary, "work done");
    const acked = await daemon2.ackSessionArtifact(sid, artifactId, principal);
    assert.ok(acked, "the ack lands after restart");
    assert.equal(acked.type, "session.artifact_acked");
    const released = daemon2.getState(sid, principal)!;
    assert.equal(released.status, "done", "ack after restart releases to the terminal outcome");
    assert.deepEqual(released.artifacts, []);
  } finally {
    await daemon2.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("CAC-97 repeat stop: a second dashboard stop on a held session conflicts and appends nothing", { timeout: 120_000 }, async () => {
  const { daemon: daemon1, dataDir } = makeDaemon();
  const principal = tenantPrincipal(TENANT);
  let sid!: string;
  try {
    const created = await daemon1.createSession({ environment: "default", principal });
    sid = created.session_id;
    await daemon1.agentFor(sid, principal).write("outbox/report.txt", "held deliverable\n");
    await daemon1.flushEvents();
    await daemon1.completeSession(sid, principal, "work done");
    assert.equal(daemon1.getState(sid, principal)!.status, "completing");
    assert.equal(
      daemon1.store.getEvents(TENANT, sid).some((e) => e.type === "session.state_changed" && e.payload.status === "stopped"),
      false,
      "no teardown stop has landed yet",
    );
  } finally {
    await daemon1.shutdown().catch(() => undefined);
  }

  const { daemon: daemon2 } = makeDaemon({ dataDir, disableReaper: true });
  try {
    assert.equal(daemon2.getState(sid, principal)!.status, "completing", "still held after the restart");
    assert.equal(daemon2.isSessionLive(sid, principal), false, "non-live after the restart");
    const first = await daemon2.stopSessionFromDashboard(sid, principal);
    assert.equal(first.stopped, true);
    assert.equal(first.status, "completing", "the first post-outcome stop lands; the done outcome stays held");
    const stoppedCount = () =>
      daemon2.store.getEvents(TENANT, sid).filter((e) => e.type === "session.state_changed" && e.payload.status === "stopped").length;
    assert.equal(stoppedCount(), 1, "exactly one stopped event landed");
    const eventCount = daemon2.store.getEvents(TENANT, sid).length;
    await assert.rejects(
      daemon2.stopSessionFromDashboard(sid, principal),
      /already completing/,
      "a repeat stop on a held session conflicts",
    );
    assert.equal(daemon2.store.getEvents(TENANT, sid).length, eventCount, "the repeat stop appends no event");
    assert.equal(stoppedCount(), 1, "no second stopped event lands");
    assert.equal(daemon2.getState(sid, principal)!.status, "completing", "still held for the ack alone");
  } finally {
    await daemon2.shutdown().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

void test("CAC-97 setWaiting refuses after a terminal outcome, held or done", { timeout: 120_000 }, async () => {
  const { daemon, dataDir } = makeDaemon();
  try {
    const principal = tenantPrincipal(TENANT);
    const heldCreated = await daemon.createSession({ environment: "default", principal });
    const heldSid = heldCreated.session_id;
    await daemon.agentFor(heldSid, principal).write("outbox/report.txt", "held deliverable\n");
    await daemon.flushEvents();
    await daemon.completeSession(heldSid, principal, "work done");
    assert.equal(daemon.getState(heldSid, principal)!.status, "completing");
    await assert.rejects(
      daemon.setWaiting(heldSid, "a late question", principal),
      /already completing/,
      "setWaiting refuses on a held session",
    );
    assert.equal(
      daemon.store.getEvents(TENANT, heldSid).some((e) => e.type === "session.waiting"),
      false,
      "no session.waiting event lands, so no wake can fire",
    );
    assert.equal(daemon.getState(heldSid, principal)!.waiting, null);

    const doneCreated = await daemon.createSession({ environment: "default", principal });
    const doneSid = doneCreated.session_id;
    await daemon.completeSession(doneSid, principal, "work done");
    assert.equal(daemon.getState(doneSid, principal)!.status, "done");
    await assert.rejects(
      daemon.setWaiting(doneSid, "a late question", principal),
      /already done/,
      "setWaiting refuses on a finished session",
    );
    assert.equal(
      daemon.store.getEvents(TENANT, doneSid).some((e) => e.type === "session.waiting"),
      false,
      "no session.waiting event lands on the finished session",
    );
    assert.equal(daemon.getState(doneSid, principal)!.status, "done");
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
