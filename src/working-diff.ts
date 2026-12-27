// Live session working-diff capture (ENC-1066). Reads git state from
// the session workspace against the recorded baseline SHA. Never
// talks to GitHub, never stages or otherwise mutates the index, and
// fails closed: a missing workspace, a missing baseline, or a git
// failure is an explicit error, never an empty diff that looks clean.

import { shq } from "./agent.js";
import { SESSION_OUTBOX_DIR } from "./artifact-outbox.js";
import { CHANNEL_MAX_OUTPUT_CHARS, type ExecChannel } from "./channel.js";
import { parseUnifiedDiff, type ParsedDiffFileStatus } from "./dashboard-diff.js";
import {
  createGitCaptureBudget,
  isValidBaselineSha,
  truncateUtf8Head,
} from "./git-capture.js";
import { redactSecrets } from "./script-safety.js";
import type { ExecResult } from "./types.js";

/** Per-file unified-diff cap. Longer file diffs truncate to this many UTF-8 bytes. */
export const WORKING_DIFF_FILE_MAX_BYTES = 64 * 1024;
/** Total unified-diff payload cap across every file in one response. */
export const WORKING_DIFF_TOTAL_MAX_BYTES = 512 * 1024;
/** Overall capture budget; a hung git command cannot stall the request past this. */
export const WORKING_DIFF_TIMEOUT_MS = 15_000;
/** Raw git listing/diff size that fails closed instead of parsing a cut payload. */
export const WORKING_DIFF_RAW_MAX_CHARS = CHANNEL_MAX_OUTPUT_CHARS;

const GIT = "git --no-pager -c core.fsmonitor=false";

export type WorkingDiffFileStatus = ParsedDiffFileStatus;

export type WorkingDiffCaptureErrorCode = "workspace_unavailable" | "git_failed";

export class WorkingDiffCaptureError extends Error {
  readonly code: WorkingDiffCaptureErrorCode;
  constructor(code: WorkingDiffCaptureErrorCode, message: string) {
    super(message);
    this.name = "WorkingDiffCaptureError";
    this.code = code;
  }
}

export type SessionWorkingDiffErrorCode =
  | "unknown_session"
  | "workspace_unavailable"
  | "no_baseline"
  | "git_failed";

/** Daemon/HTTP error for session working-diff reads. Capture failures wrap into this. */
export class SessionWorkingDiffError extends Error {
  readonly code: SessionWorkingDiffErrorCode;
  constructor(code: SessionWorkingDiffErrorCode, message: string) {
    super(message);
    this.name = "SessionWorkingDiffError";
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

interface FileCounts {
  additions: number;
  deletions: number;
  binary: boolean;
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

function outputIncomplete(res: ExecResult): boolean {
  return res.truncated === true || res.stdout.length >= WORKING_DIFF_RAW_MAX_CHARS;
}

/** Drop remote stdout/stderr past the local channel cap and mark the cut. */
function capChannelResult(res: ExecResult): ExecResult {
  const stdoutOver = res.stdout.length > WORKING_DIFF_RAW_MAX_CHARS;
  const stderrOver = res.stderr.length > WORKING_DIFF_RAW_MAX_CHARS;
  if (!stdoutOver && !stderrOver && res.truncated !== true) return res;
  return {
    stdout: stdoutOver ? res.stdout.slice(0, WORKING_DIFF_RAW_MAX_CHARS) : res.stdout,
    stderr: stderrOver ? res.stderr.slice(0, WORKING_DIFF_RAW_MAX_CHARS) : res.stderr,
    exit_code: res.exit_code,
    truncated: true,
  };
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
      files.push({ path, oldPath, status: statusFromCode(code), untracked: false });
      continue;
    }
    const path = parts[i++];
    if (!path) break;
    files.push({ path, oldPath: null, status: statusFromCode(code), untracked: false });
  }
  return files;
}

/** Parse `git diff --numstat -z` into per-path counts. */
export function parseNumstatZ(stdout: string): Map<string, FileCounts> {
  const parts = splitNul(stdout);
  const counts = new Map<string, FileCounts>();
  for (let i = 0; i < parts.length; ) {
    const row = parts[i++];
    if (!row) continue;
    const tab1 = row.indexOf("\t");
    const tab2 = tab1 === -1 ? -1 : row.indexOf("\t", tab1 + 1);
    if (tab1 === -1 || tab2 === -1) break;
    const addRaw = row.slice(0, tab1);
    const delRaw = row.slice(tab1 + 1, tab2);
    const pathField = row.slice(tab2 + 1);
    const binary = addRaw === "-" || delRaw === "-";
    const additions = binary ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delRaw, 10) || 0;
    let path = pathField;
    if (pathField === "") {
      i++; // old path
      path = parts[i++] ?? "";
    }
    if (!path) break;
    counts.set(path, { additions, deletions, binary });
  }
  return counts;
}

function splitTrackedDiffs(diffText: string): Map<string, string> {
  const byPath = new Map<string, string>();
  const normalized = diffText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const chunks = normalized.split(/(?=^diff --git )/m).filter((chunk) => chunk.startsWith("diff --git "));
  for (const chunk of chunks) {
    const parsed = parseUnifiedDiff(chunk);
    const path = parsed[0]?.path;
    if (path) byPath.set(path, chunk.endsWith("\n") ? chunk : `${chunk}\n`);
  }
  return byPath;
}

function applyCaps(
  raw: string,
  usedBytes: number,
  fileMaxBytes: number,
  totalMaxBytes: number,
): { diff: string; truncated: boolean; usedBytes: number } {
  const redacted = redactSecrets(raw);
  const remainingTotal = Math.max(0, totalMaxBytes - usedBytes);
  const cap = Math.min(fileMaxBytes, remainingTotal);
  if (cap === 0) {
    return { diff: "", truncated: redacted.length > 0, usedBytes };
  }
  const cut = truncateUtf8Head(redacted, cap);
  return {
    diff: cut.text,
    truncated: cut.truncated,
    usedBytes: usedBytes + Buffer.byteLength(cut.text, "utf8"),
  };
}

async function runProbe(
  run: (command: string) => Promise<ExecResult>,
  command: string,
): Promise<ExecResult> {
  try {
    return await run(command);
  } catch {
    throw new WorkingDiffCaptureError("workspace_unavailable", "session workspace is unavailable");
  }
}

async function probeWorkspace(run: (command: string) => Promise<ExecResult>): Promise<void> {
  // Require .git as well as the directory: remote channels mkdir -p
  // the workspace on every exec, so a deleted tree can be recreated
  // empty and a bare `test -d .` would then look reachable.
  const present = await runProbe(run, "test -d . && test -e .git");
  if (present.exit_code !== 0) {
    throw new WorkingDiffCaptureError("workspace_unavailable", "session workspace is unavailable");
  }
}

/**
 * Capture the live working diff of `channel`'s workspace against
 * `baseSha`. Includes tracked changes versus the baseline (committed
 * or not) and untracked files as additions. Read-only: no `git add`.
 * The session outbox (CAC-95) holds deliverables, not repository
 * work: a pathspec exclusion keeps it out of every listing and diff,
 * like settle capture.
 */
export async function captureWorkingDiff(
  channel: ExecChannel,
  baseSha: string,
  sessionId: string,
  opts?: { timeoutMs?: number; fileMaxBytes?: number; totalMaxBytes?: number },
): Promise<SessionWorkingDiff> {
  if (!isValidBaselineSha(baseSha)) {
    throw new WorkingDiffCaptureError("git_failed", "git diff failed");
  }
  const timeoutMs = opts?.timeoutMs ?? WORKING_DIFF_TIMEOUT_MS;
  const fileMaxBytes = opts?.fileMaxBytes ?? WORKING_DIFF_FILE_MAX_BYTES;
  const totalMaxBytes = opts?.totalMaxBytes ?? WORKING_DIFF_TOTAL_MAX_BYTES;
  const budget = createGitCaptureBudget(channel, timeoutMs);
  const run = (command: string) => budget.run(command).then(capChannelResult);
  const scope = `-- . ${shq(`:(exclude)${SESSION_OUTBOX_DIR}`)}`;

  try {
    await probeWorkspace(run);
    const inside = await runProbe(run, `${GIT} rev-parse --is-inside-work-tree`);
    if (inside.exit_code !== 0 || inside.stdout.trim() !== "true") {
      throw new WorkingDiffCaptureError("git_failed", "git diff failed");
    }
    const head = await runProbe(run, `${GIT} rev-parse HEAD`);
    const headSha = head.stdout.trim();
    if (head.exit_code !== 0 || !isValidBaselineSha(headSha)) {
      throw new WorkingDiffCaptureError("git_failed", "git diff failed");
    }
    const baseOk = await runProbe(run, `${GIT} cat-file -e ${shq(`${baseSha}^{commit}`)}`);
    if (baseOk.exit_code !== 0) {
      throw new WorkingDiffCaptureError("git_failed", "git diff failed");
    }

    const named = await run(`${GIT} diff --name-status -z -M --no-color --no-ext-diff --no-textconv ${shq(baseSha)} ${scope}`);
    if (named.exit_code !== 0 || outputIncomplete(named)) {
      throw new WorkingDiffCaptureError("git_failed", "git diff failed");
    }
    const listed = parseNameStatusZ(named.stdout);
    const seen = new Set(listed.map((file) => file.path));

    const untracked = await run(`${GIT} ls-files -z --others --exclude-standard ${scope}`);
    if (untracked.exit_code !== 0 || outputIncomplete(untracked)) {
      throw new WorkingDiffCaptureError("git_failed", "git diff failed");
    }
    for (const path of splitNul(untracked.stdout)) {
      if (!path || seen.has(path)) continue;
      listed.push({ path, oldPath: null, status: "added", untracked: true });
      seen.add(path);
    }
    listed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const numstat = await run(`${GIT} diff --numstat -z -M --no-ext-diff --no-textconv ${shq(baseSha)} ${scope}`);
    if (numstat.exit_code !== 0 || outputIncomplete(numstat)) {
      throw new WorkingDiffCaptureError("git_failed", "git diff failed");
    }
    const trackedCounts = parseNumstatZ(numstat.stdout);

    let trackedDiffs = new Map<string, string>();
    if (listed.some((file) => !file.untracked)) {
      const tracked = await run(
        `${GIT} diff --no-color --no-ext-diff --no-textconv -M ${shq(baseSha)} ${scope}`,
      );
      if (tracked.exit_code !== 0 || outputIncomplete(tracked)) {
        throw new WorkingDiffCaptureError("git_failed", "git diff failed");
      }
      trackedDiffs = splitTrackedDiffs(tracked.stdout);
    }

    const files: SessionWorkingDiffFile[] = [];
    let usedBytes = 0;
    let truncated = false;

    for (const entry of listed) {
      let counts = trackedCounts.get(entry.path) ?? { additions: 0, deletions: 0, binary: false };
      let raw = "";
      const remainingTotal = Math.max(0, totalMaxBytes - usedBytes);
      if (remainingTotal === 0) {
        // Tracked counts already came from the upfront numstat pass.
        // Untracked files keep zero counts here: another per-file git
        // exec after the cap can exhaust the shared timeout on remote
        // channels and turn a truncated 200 into 500.
        files.push({
          path: entry.path,
          old_path: entry.oldPath,
          status: entry.status,
          additions: counts.additions,
          deletions: counts.deletions,
          binary: counts.binary,
          diff: "",
          truncated: true,
        });
        truncated = true;
        continue;
      }

      if (entry.untracked) {
        const diffed = await run(
          `${GIT} diff --no-color --no-ext-diff --no-textconv --no-index -- /dev/null ${shq(entry.path)}`,
        );
        // --no-index exits 1 when the files differ, which is the expected case.
        if ((diffed.exit_code !== 0 && diffed.exit_code !== 1) || outputIncomplete(diffed)) {
          throw new WorkingDiffCaptureError("git_failed", "git diff failed");
        }
        raw = diffed.stdout;
        const parsed = parseUnifiedDiff(raw)[0];
        if (parsed) counts = { additions: parsed.additions, deletions: parsed.deletions, binary: parsed.binary };
      } else {
        raw = trackedDiffs.get(entry.path) ?? "";
        const parsed = parseUnifiedDiff(raw)[0];
        if (parsed) counts = { additions: parsed.additions, deletions: parsed.deletions, binary: parsed.binary };
      }

      const capped = applyCaps(raw, usedBytes, fileMaxBytes, totalMaxBytes);
      usedBytes = capped.usedBytes;
      if (capped.truncated) truncated = true;
      files.push({
        path: entry.path,
        old_path: entry.oldPath,
        status: entry.status,
        additions: counts.additions,
        deletions: counts.deletions,
        binary: counts.binary,
        diff: capped.diff,
        truncated: capped.truncated,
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
    if (err instanceof WorkingDiffCaptureError) throw err;
    throw new WorkingDiffCaptureError("git_failed", "git diff failed");
  } finally {
    budget.close();
  }
}
