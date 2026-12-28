// Session outbox sweep (CAC-95): read every regular file under the
// session outbox directory out of the guest through its ExecChannel
// and return custody-ready records for session.artifact_captured
// events. The daemon decides nothing about content: whatever the
// model placed inside the outbox transfers; nothing outside it is
// read. Missing or empty outbox is a clean no-op. A file that fails
// mid-read or fails hash verification is skipped with a diagnostic;
// it never aborts the sweep.

import { createHash, randomUUID } from "node:crypto";
import { SESSION_OUTBOX_DIR, isValidCapturedArtifactFilename } from "./artifact-outbox.js";
import { CHANNEL_MAX_OUTPUT_CHARS, shq, type ExecChannel } from "./channel.js";
import { redactSecrets } from "./script-safety.js";

/**
 * Raw bytes per read and per custody event part. 48 KiB
 * base64-expands to 64 KiB, so one part event stays well under
 * the Cloudflare Queues 128 KB message cap with every other
 * field present (CAC-95 chunked custody).
 */
const ARTIFACT_EVENT_CHUNK_BYTES = 48 * 1024;

/** Per-exec budget for listing, hashing, and chunk reads. */
const ARTIFACT_EXEC_TIMEOUT_MS = 30_000;

/** One chunk part of a captured outbox file, ready to ride one session.artifact_captured event. */
export interface CapturedArtifact {
  /** Server-generated id, shared by every part of one capture. */
  artifact_id: string;
  /** Path relative to the session outbox directory. */
  filename: string;
  mime: string;
  /** Total byte length of the whole file. */
  size: number;
  /** SHA-256 of the whole file (hex). */
  sha256: string;
  /** Zero-based index of this part within the file. */
  part_index: number;
  /** Total number of parts for the file (1 for an empty file). */
  part_count: number;
  /** Base64 bytes of this part only. */
  content_base64: string;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "application/typescript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".bz2": "application/x-bzip2",
  ".xz": "application/x-xz",
  ".7z": "application/x-7z-compressed",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".rtf": "application/rtf",
};

const FALLBACK_MIME_TYPE = "application/octet-stream";

/**
 * Sweep bounds. These are runaway-guest safety valves, not
 * deliverable policy: they exist so a guest that fills its
 * outbox without bound cannot exhaust daemon memory or stall
 * teardown forever. A bound that trips drops the rest of the
 * sweep with a diagnostic; custody captured so far stands.
 */
/** Most files one sweep captures. */
const ARTIFACT_MAX_FILES = 1000;
/** Most bytes one captured file may hold. */
const ARTIFACT_MAX_FILE_BYTES = 128 * 1024 * 1024;
/** Most bytes one whole sweep may capture. */
const ARTIFACT_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
/** Overall sweep budget; capture never stalls teardown past this. */
const ARTIFACT_CAPTURE_TIMEOUT_MS = 120_000;

/** Mime type for a filename from its extension; octet-stream fallback. */
export function mimeTypeForFilename(filename: string): string {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return FALLBACK_MIME_TYPE;
  return MIME_BY_EXTENSION[base.slice(dot).toLowerCase()] ?? FALLBACK_MIME_TYPE;
}

/** Assembly outcome for one artifact_id (see assembleCapturedArtifacts). */
export type AssembledArtifact =
  | {
      status: "complete";
      artifact_id: string;
      filename: string;
      mime: string;
      size: number;
      sha256: string;
      part_count: number;
      /** Reassembled bytes, or null when the caller opted out (withContent: false). */
      content: Buffer | null;
    }
  | {
      status: "incomplete";
      artifact_id: string;
      filename?: string;
      mime?: string;
      size?: number;
      sha256?: string;
      part_count?: number;
    }
  | {
      status: "invalid";
      artifact_id: string;
      filename?: string;
      mime?: string;
      size?: number;
      sha256?: string;
      part_count?: number;
      reason: string;
    };

interface ArtifactPartMeta {
  filename: string;
  mime: string;
  size: number;
  sha256: string;
  part_count: number;
}

function parseArtifactPart(
  p: Record<string, unknown>,
): { meta: ArtifactPartMeta; partIndex: number; bytes: Buffer } | { error: string } {
  const filename = p.filename;
  if (typeof filename !== "string" || !isValidCapturedArtifactFilename(filename)) {
    return { error: "invalid filename" };
  }
  const mime = p.mime;
  if (typeof mime !== "string" || mime.length === 0) return { error: "invalid mime type" };
  const size = p.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) return { error: "invalid size" };
  const sha256 = p.sha256;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) return { error: "invalid sha256" };
  const partCount = p.part_count;
  const partIndex = p.part_index;
  if (
    typeof partCount !== "number" ||
    !Number.isInteger(partCount) ||
    partCount < 1 ||
    typeof partIndex !== "number" ||
    !Number.isInteger(partIndex) ||
    partIndex < 0 ||
    partIndex >= partCount
  ) {
    return { error: "invalid part index/count" };
  }
  const contentBase64 = p.content_base64;
  if (typeof contentBase64 !== "string") return { error: "invalid content_base64" };
  const bytes = Buffer.from(contentBase64, "base64");
  if (bytes.toString("base64") !== contentBase64) return { error: "non-canonical content_base64" };
  return { meta: { filename, mime, size, sha256, part_count: partCount }, partIndex, bytes };
}

/**
 * The one custody assembler (CAC-95): fold a session's
 * session.artifact_captured part events into per-artifact
 * outcomes. Semantics, stated once:
 * - Only artifact_captured events with a string artifact_id are
 *   considered; anything else is ignored (unattributable).
 * - Parts group by artifact_id in first-appearance order. The
 *   first valid part sets the file metadata (filename, mime,
 *   total size, total sha256, part_count). Every later accepted
 *   part must repeat that metadata exactly; a mismatch makes the
 *   artifact invalid, as does any intrinsically malformed first
 *   occurrence at a part index (bad filename, bad field shapes,
 *   out-of-range index, or non-canonical base64).
 * - A repeated part_index keeps the first bytes and ignores the
 *   later delivery entirely. Any other malformed part poisons
 *   its group: the artifact is invalid no matter what else
 *   arrives for that artifact_id.
 * - An artifact with consistent metadata but missing indexes at
 *   the end is incomplete. An artifact with every index present
 *   verifies reassembled length against size and SHA-256 over
 *   the reassembled bytes; a mismatch is invalid.
 * - Across captures, the latest complete artifact for a given
 *   filename supersedes any earlier complete version of that
 *   filename, regardless of sha256: the earlier complete entry
 *   is omitted from the result entirely. An exact filename +
 *   sha256 duplicate is the special case of this rule (the
 *   later copy supersedes, the earlier is omitted).
 * Complete results carry the reassembled bytes unless the caller
 * passes {withContent: false} (dedupe callers need only the
 * verdict and must not retain a second copy of every byte).
 * This function is pure: it reads no store, clock, or guest.
 */
export function assembleCapturedArtifacts(
  events: readonly { type?: unknown; payload?: unknown }[],
  opts?: { withContent?: boolean },
): AssembledArtifact[] {
  interface Group {
    meta: ArtifactPartMeta | null;
    parts: Map<number, Buffer>;
    invalidReason: string | null;
  }
  const groups = new Map<string, Group>();
  for (const ev of events) {
    if (!ev || ev.type !== "session.artifact_captured") continue;
    const p = ev.payload;
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    const payload = p as Record<string, unknown>;
    const artifactId = payload.artifact_id;
    if (typeof artifactId !== "string" || artifactId.length === 0) continue;
    let group = groups.get(artifactId);
    if (!group) {
      group = { meta: null, parts: new Map(), invalidReason: null };
      groups.set(artifactId, group);
    }
    if (group.invalidReason !== null) continue;

    if (group.meta) {
      const meta = group.meta;
      const sameMeta =
        payload.filename === meta.filename &&
        payload.mime === meta.mime &&
        payload.size === meta.size &&
        payload.sha256 === meta.sha256 &&
        payload.part_count === meta.part_count;
      const dupIndex = payload.part_index;
      if (sameMeta && typeof dupIndex === "number" && Number.isInteger(dupIndex) && group.parts.has(dupIndex)) {
        continue;
      }
      if (!sameMeta) {
        group.invalidReason = "inconsistent metadata across parts";
        continue;
      }
    }
    const parsed = parseArtifactPart(payload);
    if ("error" in parsed) {
      group.invalidReason = parsed.error;
      continue;
    }
    if (!group.meta) group.meta = parsed.meta;
    group.parts.set(parsed.partIndex, parsed.bytes);
  }

  const results: AssembledArtifact[] = [];
  for (const [artifactId, group] of groups) {
    const base = group.meta
      ? {
          filename: group.meta.filename,
          mime: group.meta.mime,
          size: group.meta.size,
          sha256: group.meta.sha256,
          part_count: group.meta.part_count,
        }
      : {};
    if (group.invalidReason !== null) {
      group.parts.clear();
      results.push({ status: "invalid", artifact_id: artifactId, ...base, reason: group.invalidReason });
      continue;
    }
    const meta = group.meta;
    if (!meta || group.parts.size < meta.part_count) {
      group.parts.clear();
      results.push({ status: "incomplete", artifact_id: artifactId, ...base });
      continue;
    }
    const ordered: Buffer[] = [];
    const hash = createHash("sha256");
    let total = 0;
    for (let i = 0; i < meta.part_count; i++) {
      const part = group.parts.get(i)!;
      ordered.push(part);
      hash.update(part);
      total += part.length;
    }
    const content = opts?.withContent === false ? null : Buffer.concat(ordered);
    group.parts.clear();
    if (total !== meta.size) {
      results.push({ status: "invalid", artifact_id: artifactId, ...base, reason: "size mismatch" });
      continue;
    }
    if (hash.digest("hex") !== meta.sha256) {
      results.push({ status: "invalid", artifact_id: artifactId, ...base, reason: "sha256 mismatch" });
      continue;
    }
    // Round 5: the latest complete capture per filename wins.
    // Remove any earlier complete entry for this filename (an
    // exact filename+sha256 duplicate is the special case).
    // Incomplete and invalid entries keep their places.
    const earlierIndex = results.findIndex(
      (r) => r.status === "complete" && r.filename === meta.filename,
    );
    if (earlierIndex >= 0) results.splice(earlierIndex, 1);
    results.push({ status: "complete", artifact_id: artifactId, ...meta, content });
  }
  return results;
}

/**
 * The artifact id one session.artifact_acked payload carries,
 * or null when the payload holds no non-empty string id. The one
 * reader for ack payloads (CAC-96 F4): the fold and
 * ackedArtifactIds both read through here so the shapes cannot
 * drift.
 */
export function ackedArtifactIdFromPayload(payload: unknown): string | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const artifactId = (payload as Record<string, unknown>).artifact_id;
  return typeof artifactId === "string" && artifactId.length > 0 ? artifactId : null;
}

/**
 * Artifact ids a session's log has acknowledged (CAC-96):
 * every string artifact_id carried by a session.artifact_acked
 * event. Callers assemble custody first and then drop acked ids,
 * so an acked latest copy never resurrects an earlier copy of
 * the same filename. Pure, like the assembler.
 */
export function ackedArtifactIds(
  events: readonly { type?: unknown; payload?: unknown }[],
): Set<string> {
  const acked = new Set<string>();
  for (const ev of events) {
    if (!ev || ev.type !== "session.artifact_acked") continue;
    const artifactId = ackedArtifactIdFromPayload(ev.payload);
    if (artifactId !== null) acked.add(artifactId);
  }
  return acked;
}

function diagnose(sessionId: string | undefined, message: string): void {
  const detail = redactSecrets(message).slice(0, 300);
  const where = sessionId ? ` (session ${sessionId})` : "";
  process.stderr.write(`[cac] session artifact capture failed${where}: ${detail}\n`);
}

function errorDetail(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/** How the outbox listing ended: present, absent, or failed. */
export type ArtifactListingOutcome = "ok" | "missing" | "failed";

/** Remaining exec timeout under a sweep deadline (never positive past it). */
function execTimeoutFor(deadlineMs: number): number {
  return Math.min(ARTIFACT_EXEC_TIMEOUT_MS, deadlineMs - Date.now());
}

/**
 * List regular files under the outbox, relative to it, sorted.
 * `test -d` exit 1 means the outbox is missing (a clean no-op);
 * exit above 1, a channel throw, a find failure, or truncated
 * output means the listing failed. The caller diagnoses a failed
 * listing distinctly from a clean empty sweep. The find never
 * follows symlinks (-P: a symlinked outbox root or subdir yields
 * nothing) and skips multi-link files (-links 1: a hard link to
 * an outside file would smuggle outside content in, and one
 * inode must count once). -print0 keeps filenames with spaces
 * and other bytes intact.
 */
async function listOutboxFiles(
  channel: ExecChannel,
  sessionId: string | undefined,
  deadlineMs: number,
): Promise<{ outcome: ArtifactListingOutcome; files: string[] }> {
  const dir = shq(SESSION_OUTBOX_DIR);
  const failed = { outcome: "failed" as const, files: [] };
  if (execTimeoutFor(deadlineMs) <= 0) return failed;
  let present: Awaited<ReturnType<ExecChannel["run"]>>;
  try {
    present = await channel.run(`test -d ${dir}`, { timeout_ms: execTimeoutFor(deadlineMs) });
  } catch {
    return failed;
  }
  if (present.exit_code === 1) return { outcome: "missing", files: [] };
  if (present.exit_code !== 0) return failed;
  let res: Awaited<ReturnType<ExecChannel["run"]>>;
  try {
    res = await channel.run(`find -P ${dir} -type f -links 1 -print0`, {
      timeout_ms: execTimeoutFor(deadlineMs),
    });
  } catch {
    return failed;
  }
  if (res.exit_code !== 0 || res.truncated === true || res.stdout.length >= CHANNEL_MAX_OUTPUT_CHARS) {
    return failed;
  }
  const prefix = `${SESSION_OUTBOX_DIR}/`;
  const files = new Set<string>();
  let invalidCount = 0;
  for (const entry of res.stdout.split("\0")) {
    if (!entry.startsWith(prefix)) continue;
    const rel = entry.slice(prefix.length);
    if (!isValidCapturedArtifactFilename(rel)) {
      invalidCount++;
      continue;
    }
    files.add(rel);
  }
  if (invalidCount > 0) {
    diagnose(sessionId, `skipped ${invalidCount} outbox entries with invalid filenames`);
  }
  return { outcome: "ok", files: [...files].sort() };
}

/** Guest-side SHA-256 for one outbox file, or null when it cannot be read. */
async function guestSha256(channel: ExecChannel, relPath: string, timeoutMs: number): Promise<string | null> {
  const path = `${SESSION_OUTBOX_DIR}/${relPath}`;
  const res = await channel.run(`sha256sum -- ${shq(path)}`, { timeout_ms: timeoutMs });
  if (res.exit_code !== 0 || res.truncated === true) return null;
  const match = /^([a-f0-9]{64})(?:\s|$)/.exec(res.stdout.trimStart());
  return match ? match[1] : null;
}

/**
 * Read one outbox file in fixed-size chunks until a short chunk
 * signals EOF, and return one part record per chunk. Returns null
 * (and diagnoses) on any failure: the caller skips the file and
 * keeps sweeping the rest.
 */
async function readOutboxFile(
  channel: ExecChannel,
  relPath: string,
  chunkBytes: number,
  blockBytes: number,
  limitBytes: number,
  deadlineMs: number,
  sessionId: string | undefined,
): Promise<CapturedArtifact[] | null> {
  const path = `${SESSION_OUTBOX_DIR}/${relPath}`;
  const skip = (message: string): null => {
    diagnose(sessionId, `skipped ${path}: ${message}`);
    return null;
  };
  if (execTimeoutFor(deadlineMs) <= 0) return skip("capture timeout exceeded");
  let expectedHash: string | null;
  try {
    expectedHash = await guestSha256(channel, relPath, execTimeoutFor(deadlineMs));
  } catch (err) {
    return skip(`hash unavailable (${errorDetail(err)})`);
  }
  if (expectedHash === null) return skip("hash unavailable");

  const blocksPerChunk = chunkBytes / blockBytes;
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let totalBytes = 0;
  for (let offset = 0; ; offset += chunkBytes) {
    if (execTimeoutFor(deadlineMs) <= 0) return skip("capture timeout exceeded");
    let res: Awaited<ReturnType<ExecChannel["run"]>>;
    try {
      res = await channel.run(
        `set -o pipefail; dd if=${shq(path)} bs=${blockBytes} skip=${offset / blockBytes} count=${blocksPerChunk} 2>/dev/null | base64 -w0`,
        { timeout_ms: execTimeoutFor(deadlineMs) },
      );
    } catch (err) {
      return skip(`read failed (${errorDetail(err)})`);
    }
    if (res.exit_code !== 0) return skip(`read failed (exit ${res.exit_code})`);
    if (res.truncated === true) return skip("read truncated by channel cap");
    const encoded = res.stdout.trim();
    const bytes = Buffer.from(encoded, "base64");
    // Each chunk travels as its own base64 document, so a canonical
    // re-encode must reproduce it exactly; anything else was cut or
    // mangled in transit. Size comes from the bytes, never from a
    // guest-reported length.
    if (bytes.toString("base64") !== encoded) return skip("invalid chunk encoding");
    if (bytes.length > chunkBytes) return skip("chunk larger than requested");
    chunks.push(bytes);
    hash.update(bytes);
    totalBytes += bytes.length;
    if (totalBytes > limitBytes) return skip(`file exceeds the ${limitBytes} byte capture cap`);
    if (bytes.length < chunkBytes) break;
  }

  const sha256 = hash.digest("hex");
  if (sha256 !== expectedHash) return skip("hash mismatch");
  // The loop always ends on a short chunk. A trailing empty chunk
  // is only the EOF probe on an exact-multiple file; an empty file
  // keeps its single empty part.
  if (chunks.length > 1 && chunks[chunks.length - 1].length === 0) chunks.pop();
  const artifact_id = randomUUID();
  const mime = mimeTypeForFilename(relPath);
  return chunks.map((bytes, part_index) => ({
    artifact_id,
    filename: relPath,
    mime,
    size: totalBytes,
    sha256,
    part_index,
    part_count: chunks.length,
    content_base64: bytes.toString("base64"),
  }));
}

/**
 * Capture every file in the session outbox through `channel`,
 * one file at a time (sorted order). Each file's part records go
 * to `onFile` as soon as the file is read and verified, then the
 * caller owns them; nothing accumulates a whole-sweep copy here.
 * Missing or empty outbox is a clean no-op with listing "missing"
 * or "ok". A failed listing returns listing "failed" and the
 * caller diagnoses it distinctly. Individual file failures are
 * diagnosed and skipped, and a throwing `onFile` skips only that
 * file; this function never throws. `onFile` returns the byte
 * count it emitted for that file. `failures` counts every file
 * the sweep did not deliver (read failures, emit failures, and
 * files dropped unattempted by a bound), so retry callers can
 * tell a complete sweep from a partial one.
 *
 * Bounds: at most maxFiles files (the first in sorted order), at
 * most maxFileBytes per file, at most maxTotalBytes across the
 * sweep, and at most timeoutMs overall. A bound that trips drops
 * the rest of the sweep with a diagnostic; custody so far stands.
 */
export async function captureSessionArtifacts(
  channel: ExecChannel,
  opts: {
    onFile: (parts: CapturedArtifact[]) => Promise<number> | number;
    sessionId?: string;
    chunkBytes?: number;
    maxFiles?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    timeoutMs?: number;
  },
): Promise<{ listing: ArtifactListingOutcome; failures: number }> {
  const chunkBytes = opts.chunkBytes ?? ARTIFACT_EVENT_CHUNK_BYTES;
  const blockBytes = chunkBytes <= 64 * 1024 ? chunkBytes : 64 * 1024;
  const maxFiles = opts.maxFiles ?? ARTIFACT_MAX_FILES;
  const maxFileBytes = opts.maxFileBytes ?? ARTIFACT_MAX_FILE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? ARTIFACT_MAX_TOTAL_BYTES;
  const timeoutMs = opts.timeoutMs ?? ARTIFACT_CAPTURE_TIMEOUT_MS;
  const boundsValid = [maxFiles, maxFileBytes, maxTotalBytes, timeoutMs].every(
    (n) => Number.isInteger(n) && n > 0,
  );
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes % blockBytes !== 0 || !boundsValid) {
    diagnose(opts.sessionId, "invalid capture bounds");
    return { listing: "failed", failures: 0 };
  }
  const deadlineMs = Date.now() + timeoutMs;
  const listed = await listOutboxFiles(channel, opts.sessionId, deadlineMs);
  if (listed.outcome !== "ok") return { listing: listed.outcome, failures: 0 };
  let files = listed.files;
  let failures = 0;
  if (files.length > maxFiles) {
    failures += files.length - maxFiles;
    diagnose(opts.sessionId, `outbox holds ${files.length} files; capturing the first ${maxFiles}`);
    files = files.slice(0, maxFiles);
  }
  let remainingBytes = maxTotalBytes;
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const relPath = files[fileIndex];
    if (Date.now() >= deadlineMs) {
      diagnose(opts.sessionId, "capture timeout exceeded; skipping remaining files");
      failures += files.length - fileIndex;
      break;
    }
    if (remainingBytes <= 0) {
      diagnose(opts.sessionId, `total capture cap ${maxTotalBytes} bytes reached; skipping remaining files`);
      failures += files.length - fileIndex;
      break;
    }
    const parts = await readOutboxFile(
      channel,
      relPath,
      chunkBytes,
      blockBytes,
      Math.min(maxFileBytes, remainingBytes),
      deadlineMs,
      opts.sessionId,
    ).catch((err: unknown) => {
      diagnose(opts.sessionId, `skipped ${SESSION_OUTBOX_DIR}/${relPath}: ${errorDetail(err)}`);
      return null;
    });
    if (!parts) {
      failures++;
      continue;
    }
    try {
      // The total cap charges bytes the caller actually emitted,
      // not the pre-read guest size: a deduped or partially
      // emitted file costs only what landed.
      const emitted = await opts.onFile(parts);
      if (Number.isFinite(emitted) && emitted > 0) remainingBytes -= emitted;
    } catch (err) {
      failures++;
      diagnose(opts.sessionId, `skipped ${SESSION_OUTBOX_DIR}/${relPath}: emit failed (${errorDetail(err)})`);
    }
  }
  return { listing: "ok", failures };
}
