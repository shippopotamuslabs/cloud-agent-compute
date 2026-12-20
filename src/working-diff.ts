// Live session working-diff capture (ENC-1066). Reads git state from
// the session workspace against the recorded baseline SHA. Never
// talks to GitHub, never stages or otherwise mutates the index, and
// fails closed: a missing workspace, a missing baseline, or a git
// failure is an explicit error, never an empty diff that looks clean.

import { shq } from "./agent.js";
import type { ExecChannel } from "./channel.js";
import { parseUnifiedDiff } from "./dashboard-diff.js";
import { redactSecrets } from "./script-safety.js";

/** Per-file unified-diff cap. Longer file diffs truncate to this many UTF-8 bytes. */
export const WORKING_DIFF_FILE_MAX_BYTES = 64 * 1024;
/** Total unified-diff payload cap across every file in one response. */
export const WORKING_DIFF_TOTAL_MAX_BYTES = 512 * 1024;
/** Overall capture budget; a hung git command cannot stall the request past this. */
export const WORKING_DIFF_TIMEOUT_MS = 15_000;

const BASE_SHA_RE = /^[0-9a-f]{7,64}$/;

export type WorkingDiffFileStatus = "added" | "deleted" | "modified";

export type WorkingDiffErrorCode =
  | "unknown_session"
  | "workspace_unavailable"
  | "no_baseline"
  | "git_failed";

export class WorkingDiffError extends Error {
  readonly code: WorkingDiffErrorCode;
  constructor(code: WorkingDiffErrorCode, message: string) {
    super(message);
    this.name = "WorkingDiffError";
    this.code = code;
  }
}

export interface SessionWorkingDiffFile {
  path: string;
  /** Previous path when git detected a rename; otherwise null. */
  old_path: string | null;
  status: WorkingDiffFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  /** Unified diff for this file. Empty when the file was omitted by the total cap. */
  diff: string;
  truncated: boolean;
}

export interface SessionWorkingDiff {
  session_id: string;
  /** Ref the diff is computed against: the recorded baseline SHA. */
  base_ref: string;
  base_sha: string;
  head_sha: string;
  clean: boolean;
  truncated: boolean;
  file_max_bytes: number;
  total_max_bytes: number;
  files: SessionWorkingDiffFile[];
}

interface ListedFile {
  path: string;
  oldPath: string | null;
  status: WorkingDiffFileStatus;
  untracked: boolean;
}

function splitNul(stdout: string): string[] {
  const parts = stdout.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function statusFromCode(code: string): WorkingDiffFileStatus {
  const kind = code.charAt(0);
  if (kind === "A" || kind === "C") return "added";
  if (kind === "D") return "deleted";
  return "modified";
}

/** Parse `git diff --name-status -z -M` output into file rows. */
export function parseNameStatusZ(stdout: string): ListedFile[] {
  const parts = splitNul(stdout);
  const files: ListedFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++];
    if (!code) continue;
    const kind = code.charAt(0);
    if (kind === "R" || kind === "C") {
      const oldPath = parts[i++];
      const path = parts[i++];
      if (!oldPath || !path) break;
      files.push({
        path,
        oldPath,
        status: statusFromCode(code),
        untracked: false,
      });
      continue;
    }
    const path = parts[i++];
    if (!path) break;
    files.push({ path, oldPath: null, status: statusFromCode(code), untracked: false });
  }
  return files;
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

function countsFromDiff(diff: string): { additions: number; deletions: number; binary: boolean } {
  const parsed = parseUnifiedDiff(diff);
  if (parsed.length === 0) {
    const binary = /^Binary files /m.test(diff) || /^GIT binary patch$/m.test(diff);
    return { additions: 0, deletions: 0, binary };
  }
  return {
    additions: parsed[0].additions,
    deletions: parsed[0].deletions,
    binary: parsed[0].binary,
  };
}

/**
 * Capture the live working diff of `channel`'s workspace against
 * `baseSha`. Includes tracked changes versus the baseline (committed
 * or not) and untracked files as additions. Read-only: no `git add`.
 */
export async function captureWorkingDiff(
  channel: ExecChannel,
  baseSha: string,
  sessionId: string,
  opts?: { timeoutMs?: number; fileMaxBytes?: number; totalMaxBytes?: number },
): Promise<SessionWorkingDiff> {
  if (!BASE_SHA_RE.test(baseSha)) {
    throw new WorkingDiffError("no_baseline", "session has no git baseline");
  }
  const timeoutMs = opts?.timeoutMs ?? WORKING_DIFF_TIMEOUT_MS;
  const fileMaxBytes = opts?.fileMaxBytes ?? WORKING_DIFF_FILE_MAX_BYTES;
  const totalMaxBytes = opts?.totalMaxBytes ?? WORKING_DIFF_TOTAL_MAX_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  const remaining = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  const run = (command: string) =>
    channel.run(command, { timeout_ms: remaining(), signal: controller.signal });

  try {
    const present = await run("test -d .");
    if (present.exit_code !== 0) {
      throw new WorkingDiffError("workspace_unavailable", "session workspace is unavailable");
    }
    const inside = await run("git rev-parse --is-inside-work-tree");
    if (inside.exit_code !== 0 || inside.stdout.trim() !== "true") {
      throw new WorkingDiffError("git_failed", "git diff failed");
    }
    const head = await run("git rev-parse HEAD");
    const headSha = head.stdout.trim();
    if (head.exit_code !== 0 || !BASE_SHA_RE.test(headSha)) {
      throw new WorkingDiffError("git_failed", "git diff failed");
    }
    const baseOk = await run(`git cat-file -e ${shq(`${baseSha}^{commit}`)}`);
    if (baseOk.exit_code !== 0) {
      throw new WorkingDiffError("git_failed", "git diff failed");
    }

    const named = await run(`git --no-pager diff --name-status -z -M --no-color ${shq(baseSha)}`);
    if (named.exit_code !== 0) {
      throw new WorkingDiffError("git_failed", "git diff failed");
    }
    const listed = parseNameStatusZ(named.stdout);
    const seen = new Set(listed.map((file) => file.path));

    const untracked = await run("git ls-files -z --others --exclude-standard");
    if (untracked.exit_code !== 0) {
      throw new WorkingDiffError("git_failed", "git diff failed");
    }
    for (const path of splitNul(untracked.stdout)) {
      if (!path || seen.has(path)) continue;
      listed.push({ path, oldPath: null, status: "added", untracked: true });
      seen.add(path);
    }

    listed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const files: SessionWorkingDiffFile[] = [];
    let usedBytes = 0;
    let truncated = false;

    for (const entry of listed) {
      let raw = "";
      if (entry.untracked) {
        const diffed = await run(`git --no-pager diff --no-color --no-index -- /dev/null ${shq(entry.path)}`);
        // --no-index exits 1 when the files differ, which is the expected case.
        if (diffed.exit_code !== 0 && diffed.exit_code !== 1) {
          throw new WorkingDiffError("git_failed", "git diff failed");
        }
        raw = diffed.stdout;
      } else {
        const pathArgs = entry.oldPath && entry.oldPath !== entry.path
          ? `${shq(entry.oldPath)} ${shq(entry.path)}`
          : shq(entry.path);
        const diffed = await run(
          `git --no-pager diff --no-color --no-ext-diff -M ${shq(baseSha)} -- ${pathArgs}`,
        );
        if (diffed.exit_code !== 0) {
          throw new WorkingDiffError("git_failed", "git diff failed");
        }
        raw = diffed.stdout;
      }

      const redacted = redactSecrets(raw);
      const counts = countsFromDiff(redacted);
      const remainingTotal = Math.max(0, totalMaxBytes - usedBytes);
      const cap = Math.min(fileMaxBytes, remainingTotal);
      let diffText = "";
      let fileTruncated = false;
      if (cap === 0) {
        fileTruncated = redacted.length > 0;
      } else {
        const cut = truncateUtf8(redacted, cap);
        diffText = cut.text;
        fileTruncated = cut.truncated;
      }
      usedBytes += Buffer.byteLength(diffText, "utf8");
      if (fileTruncated) truncated = true;
      files.push({
        path: entry.path,
        old_path: entry.oldPath,
        status: entry.status,
        additions: counts.additions,
        deletions: counts.deletions,
        binary: counts.binary,
        diff: diffText,
        truncated: fileTruncated,
      });
    }

    return {
      session_id: sessionId,
      base_ref: baseSha,
      base_sha: baseSha,
      head_sha: headSha,
      clean: files.length === 0,
      truncated,
      file_max_bytes: fileMaxBytes,
      total_max_bytes: totalMaxBytes,
      files,
    };
  } catch (err) {
    if (err instanceof WorkingDiffError) throw err;
    throw new WorkingDiffError("git_failed", "git diff failed");
  } finally {
    clearTimeout(timer);
  }
}
