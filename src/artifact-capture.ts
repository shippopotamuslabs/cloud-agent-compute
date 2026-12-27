// Session outbox sweep (CAC-95): read every regular file under the
// session outbox directory out of the guest through its ExecChannel
// and return custody-ready records for session.artifact_captured
// events. The daemon decides nothing about content: whatever the
// model placed inside the outbox transfers; nothing outside it is
// read. Missing or empty outbox is a clean no-op. A file that fails
// mid-read or fails hash verification is skipped with a diagnostic;
// it never aborts the sweep.

import { createHash, randomUUID } from "node:crypto";
import { SESSION_OUTBOX_DIR } from "./artifact-outbox.js";
import { CHANNEL_MAX_OUTPUT_CHARS, shq, type ExecChannel } from "./channel.js";
import { redactSecrets } from "./script-safety.js";

/**
 * Raw bytes per read and per custody event part. 48 KiB
 * base64-expands to 64 KiB, so one part event stays well under
 * the Cloudflare Queues 128 KB message cap with every other
 * field present (CAC-95 chunked custody).
 */
export const ARTIFACT_EVENT_CHUNK_BYTES = 48 * 1024;

/** Per-exec budget for listing, hashing, and chunk reads. */
export const ARTIFACT_EXEC_TIMEOUT_MS = 30_000;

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
};

export const FALLBACK_MIME_TYPE = "application/octet-stream";

/** Mime type for a filename from its extension; octet-stream fallback. */
export function mimeTypeForFilename(filename: string): string {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return FALLBACK_MIME_TYPE;
  return MIME_BY_EXTENSION[base.slice(dot).toLowerCase()] ?? FALLBACK_MIME_TYPE;
}

function diagnose(sessionId: string | undefined, message: string): void {
  const detail = redactSecrets(message).slice(0, 300);
  const where = sessionId ? ` (session ${sessionId})` : "";
  process.stderr.write(`[cac] session artifact capture failed${where}: ${detail}\n`);
}

function errorDetail(err: unknown): string {
  return redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * List regular files under the outbox, relative to it, sorted.
 * A missing outbox directory reads as an empty list. A listing
 * failure (non-zero exit, truncated output) also reads empty, with
 * a diagnostic: the sweep is best-effort and closing over a partial
 * listing could silently drop deliverables.
 */
async function listOutboxFiles(channel: ExecChannel, sessionId: string | undefined): Promise<string[]> {
  const dir = shq(SESSION_OUTBOX_DIR);
  let present: Awaited<ReturnType<ExecChannel["run"]>>;
  try {
    present = await channel.run(`test -d ${dir}`, { timeout_ms: ARTIFACT_EXEC_TIMEOUT_MS });
  } catch (err) {
    diagnose(sessionId, `outbox listing failed: ${errorDetail(err)}`);
    return [];
  }
  if (present.exit_code !== 0) return [];
  let res: Awaited<ReturnType<ExecChannel["run"]>>;
  try {
    // -print0 keeps filenames with spaces (and any other bytes) intact.
    res = await channel.run(`find ${dir} -type f -print0`, { timeout_ms: ARTIFACT_EXEC_TIMEOUT_MS });
  } catch (err) {
    diagnose(sessionId, `outbox listing failed: ${errorDetail(err)}`);
    return [];
  }
  if (res.exit_code !== 0 || res.truncated === true || res.stdout.length >= CHANNEL_MAX_OUTPUT_CHARS) {
    diagnose(sessionId, `outbox listing failed (exit ${res.exit_code})`);
    return [];
  }
  const prefix = `${SESSION_OUTBOX_DIR}/`;
  const files = new Set<string>();
  for (const entry of res.stdout.split("\0")) {
    if (!entry.startsWith(prefix)) continue;
    const rel = entry.slice(prefix.length);
    if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) continue;
    files.add(rel);
  }
  return [...files].sort();
}

/** Guest-side SHA-256 for one outbox file, or null when it cannot be read. */
async function guestSha256(channel: ExecChannel, relPath: string): Promise<string | null> {
  const path = `${SESSION_OUTBOX_DIR}/${relPath}`;
  const res = await channel.run(`sha256sum -- ${shq(path)}`, { timeout_ms: ARTIFACT_EXEC_TIMEOUT_MS });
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
  sessionId: string | undefined,
): Promise<CapturedArtifact[] | null> {
  const path = `${SESSION_OUTBOX_DIR}/${relPath}`;
  const skip = (message: string): null => {
    diagnose(sessionId, `skipped ${path}: ${message}`);
    return null;
  };
  let expectedHash: string | null;
  try {
    expectedHash = await guestSha256(channel, relPath);
  } catch (err) {
    return skip(`hash unavailable (${errorDetail(err)})`);
  }
  if (expectedHash === null) return skip("hash unavailable");

  const blocksPerChunk = chunkBytes / blockBytes;
  const chunks: Buffer[] = [];
  const hash = createHash("sha256");
  let totalBytes = 0;
  for (let offset = 0; ; offset += chunkBytes) {
    let res: Awaited<ReturnType<ExecChannel["run"]>>;
    try {
      res = await channel.run(
        `set -o pipefail; dd if=${shq(path)} bs=${blockBytes} skip=${offset / blockBytes} count=${blocksPerChunk} 2>/dev/null | base64 -w0`,
        { timeout_ms: ARTIFACT_EXEC_TIMEOUT_MS },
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
 * Capture every file in the session outbox through `channel`, as
 * one part record per chunk (files in sorted order, parts in file
 * order). Missing or empty outbox returns []. Individual file
 * failures are diagnosed and skipped; this function never throws.
 */
export async function captureSessionArtifacts(
  channel: ExecChannel,
  opts?: { sessionId?: string; chunkBytes?: number },
): Promise<CapturedArtifact[]> {
  const chunkBytes = opts?.chunkBytes ?? ARTIFACT_EVENT_CHUNK_BYTES;
  const blockBytes = chunkBytes <= 64 * 1024 ? chunkBytes : 64 * 1024;
  if (!Number.isInteger(chunkBytes) || chunkBytes <= 0 || chunkBytes % blockBytes !== 0) {
    diagnose(opts?.sessionId, `invalid chunk size ${String(chunkBytes)}`);
    return [];
  }
  const files = await listOutboxFiles(channel, opts?.sessionId);
  const artifacts: CapturedArtifact[] = [];
  for (const relPath of files) {
    const parts = await readOutboxFile(channel, relPath, chunkBytes, blockBytes, opts?.sessionId).catch((err: unknown) => {
      diagnose(opts?.sessionId, `skipped ${SESSION_OUTBOX_DIR}/${relPath}: ${errorDetail(err)}`);
      return null;
    });
    if (parts) artifacts.push(...parts);
  }
  return artifacts;
}
