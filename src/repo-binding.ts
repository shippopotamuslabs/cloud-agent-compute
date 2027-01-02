// Environment repository binding (ENC-1013): strict slug validation
// plus the channel-level git operations for clone, baseline capture,
// and settle-time diff capture. Every operation runs through a direct
// ExecChannel.run on the session channel: clone commands carrying a
// minted installation token never go through agent.invoke, so a token
// URL can never enter the persisted event log as an exec target. The
// daemon mints tokens (see vault.ts GitHubAppMinter); this module only
// shapes shell commands and sanitizes anything that comes back.

import { shq } from "./agent.js";
import { outboxExcludePathspec } from "./artifact-outbox.js";
import type { ExecChannel } from "./channel.js";
import { createGitCaptureBudget, isValidBaselineSha, truncateUtf8Head } from "./git-capture.js";
import { redactSecrets } from "./script-safety.js";

/** Byte cap on a captured settle diff; longer diffs truncate to this cap. */
export const SESSION_DIFF_MAX_BYTES = 512 * 1024;
/** Overall settle-capture budget; capture never hangs a teardown past this. */
export const SESSION_DIFF_CAPTURE_TIMEOUT_MS = 15_000;
/** Baseline HEAD probe budget at session start. */
export const SESSION_BASELINE_TIMEOUT_MS = 15_000;
/** Clone budget; a bound repository that cannot clone fails the build. */
export const REPO_CLONE_TIMEOUT_MS = 120_000;

/**
 * Strict GitHub slug shape for a bound repository: `owner/name` where
 * the owner is 1 to 39 characters of letters, digits, and single
 * hyphens (never leading, trailing, or doubled) and the name is 1 to
 * 100 characters of letters, digits, '.', '_', and '-' (never a bare
 * "." or "..", never starting or ending with '.' or '-', never
 * containing ".."). Rejecting everything else at creation keeps shell
 * quoting and GitHub semantics boring downstream.
 */
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_NAME_RE = /^[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?$/;

export class RepoBindingValidationError extends Error {}

/** Normalize an optional creation-time slug: blank means unbound (null). */
export function normalizeRepoSlug(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw new RepoBindingValidationError("repository must be a GitHub repo slug like owner/name");
  }
  const slug = value.trim();
  if (slug === "") return null;
  return validateRepoSlug(slug);
}

/** Validate one non-empty slug, returning it unchanged when legal. */
export function validateRepoSlug(slug: string): string {
  const parts = slug.split("/");
  const ok =
    parts.length === 2 &&
    OWNER_RE.test(parts[0]) &&
    parts[1].length <= 100 &&
    REPO_NAME_RE.test(parts[1]) &&
    !parts[1].includes("..");
  if (!ok) {
    throw new RepoBindingValidationError(
      `invalid repository slug: ${slug} (use owner/name format, for example octocat/hello-world)`,
    );
  }
  return slug;
}

/** The clean remote URL a cloned workdir keeps after the token scrub. */
export function repoCloneUrl(repository: string): string {
  return `https://github.com/${repository}.git`;
}

function errorText(result: { stderr: string; stdout: string }, token?: string): string {
  let text = (result.stderr || result.stdout || "").trim();
  if (token) text = text.split(token).join("<redacted>");
  text = redactSecrets(text);
  // First non-empty line only: git usage spam after the real error
  // line would bury the message in logs and failure surfaces.
  const firstLine = text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return firstLine.slice(0, 512);
}

/**
 * Clone the bound repository into the channel workdir root, then scrub
 * the remote URL back to the tokenless form so no credential persists
 * into snapshots. Skips silently when `.git` already exists in the
 * workdir (a legacy manual clone) unless `opts.branch` is specified,
 * in which case it fetches and checks out that branch. A clone or
 * checkout failure throws a plain error carrying the redacted git
 * output; callers fail the setup or bootstrap build with it rather
 * than swallowing it.
 */
export async function cloneBoundRepository(
  channel: ExecChannel,
  repository: string,
  token: string,
  opts?: { branch?: string },
): Promise<void> {
  const branch = opts?.branch;
  if (branch !== undefined && !isValidHeadBranch(branch)) {
    throw new RepoBindingValidationError(`invalid branch name: ${branch}`);
  }
  const existing = await channel.run("test -e .git && echo present || echo absent", {
    timeout_ms: SESSION_BASELINE_TIMEOUT_MS,
  });
  if (existing.stdout.trim() === "present") {
    if (branch !== undefined) {
      await checkoutBoundRepositoryBranch(channel, repository, token, branch);
    }
    return;
  }
  const clean = repoCloneUrl(repository);
  const tokenUrl = `https://x-access-token:${token}@github.com/${repository}.git`;
  const branchArg = branch !== undefined ? ` --branch ${shq(branch)}` : "";
  const cloned = await channel.run(`git clone --quiet${branchArg} ${shq(tokenUrl)} .`, {
    timeout_ms: REPO_CLONE_TIMEOUT_MS,
  });
  if (cloned.exit_code !== 0) {
    throw new Error(`could not clone repository ${repository}: ${errorText(cloned, token) || `git exited ${cloned.exit_code}`}`);
  }
  const scrubbed = await channel.run(`git remote set-url origin ${shq(clean)}`, {
    timeout_ms: SESSION_BASELINE_TIMEOUT_MS,
  });
  if (scrubbed.exit_code !== 0) {
    throw new Error(`could not clean the cloned repository remote: ${errorText(scrubbed, token) || `git exited ${scrubbed.exit_code}`}`);
  }
}

/**
 * Fetch and check out a requested branch in an already-cloned bound
 * repository workdir. The authenticated URL is passed directly to
 * `git fetch` and never written to `.git/config`.
 */
export async function checkoutBoundRepositoryBranch(
  channel: ExecChannel,
  repository: string,
  token: string,
  branch: string,
): Promise<void> {
  if (!isValidHeadBranch(branch)) {
    throw new RepoBindingValidationError(`invalid branch name: ${branch}`);
  }
  const tokenUrl = `https://x-access-token:${token}@github.com/${repository}.git`;
  const fetched = await channel.run(
    `git fetch --quiet ${shq(tokenUrl)} ${shq(`refs/heads/${branch}:refs/remotes/origin/${branch}`)}`,
    { timeout_ms: REPO_CLONE_TIMEOUT_MS },
  );
  if (fetched.exit_code !== 0) {
    throw new Error(
      `could not fetch branch ${branch} from ${repository}: ${errorText(fetched, token) || `git exited ${fetched.exit_code}`}`,
    );
  }
  const checkedOut = await channel.run(
    `git checkout --quiet -B ${shq(branch)} ${shq(`refs/remotes/origin/${branch}`)}`,
    { timeout_ms: SESSION_BASELINE_TIMEOUT_MS },
  );
  if (checkedOut.exit_code !== 0) {
    throw new Error(
      `could not check out branch ${branch}: ${errorText(checkedOut, token) || `git exited ${checkedOut.exit_code}`}`,
    );
  }
}

/**
 * Capture the workdir HEAD commit as a session baseline. Returns null
 * when git answers anything but a hex sha (no repo, no commits,
 * timeout): the session then simply never produces a diff.
 */
export async function captureBaselineHead(channel: ExecChannel): Promise<string | null> {
  const res = await channel.run("git rev-parse HEAD", { timeout_ms: SESSION_BASELINE_TIMEOUT_MS });
  if (res.exit_code !== 0) return null;
  const sha = res.stdout.trim();
  return isValidBaselineSha(sha) ? sha : null;
}

/** Git branch names GitHub accepts as a pull-request head: no spaces, no `..`, no leading slash. */
const HEAD_BRANCH_RE = /^(?!\/)(?!.*\.\.)[^\s~^:?*[\\]{1,255}$/;

/**
 * Capture the workdir branch name for pull-request linkage (ENC-1069).
 * Returns null for a detached HEAD, a missing repo, or a name GitHub
 * would reject as a pull-request head.
 */
export function isValidHeadBranch(value: string): boolean {
  return value !== "HEAD" && !value.startsWith("-") && HEAD_BRANCH_RE.test(value);
}

/**
 * Probe the workdir HEAD shape (CAC-107): a named branch, a confirmed
 * detached HEAD, or null when the probe is unavailable (non-zero
 * exit, timeout, invalid output other than the detached marker).
 * Callers that clear stored state on detach opt in explicitly; the
 * null case never clears anything.
 */
export async function captureHeadBranchState(
  channel: ExecChannel,
): Promise<{ branch: string } | { detached: true } | null> {
  const res = await channel.run("git rev-parse --abbrev-ref HEAD", { timeout_ms: SESSION_BASELINE_TIMEOUT_MS });
  if (res.exit_code !== 0) return null;
  const branch = res.stdout.trim();
  if (branch === "HEAD") return { detached: true };
  return isValidHeadBranch(branch) ? { branch } : null;
}

export async function captureHeadBranch(channel: ExecChannel): Promise<string | null> {
  const state = await captureHeadBranchState(channel);
  return state && "branch" in state ? state.branch : null;
}

export interface SessionDiffCapture {
  base: string;
  diff: string;
  truncated: boolean;
}

/**
 * Capture the workdir diff against the baseline commit: stage every
 * change, then diff the index against the base (falling back to a
 * plain worktree diff when staging failed). Output truncates to
 * SESSION_DIFF_MAX_BYTES with `truncated: true`, and secrets redact
 * before anything is persisted. Throws on channel or git failure;
 * the caller (daemon settle capture) catches and continues.
 *
 * The session outbox (CAC-95) holds deliverables, not repository
 * work: a pathspec exclusion keeps unstaged outbox files out of
 * staging. It also hides outbox files from both diff shapes,
 * including files the session staged earlier; those stay in the
 * index (the exclusion scopes the diffs, it unstages nothing).
 */
export async function captureSessionDiff(
  channel: ExecChannel,
  base: string,
  opts?: { timeoutMs?: number },
): Promise<SessionDiffCapture> {
  if (!isValidBaselineSha(base)) throw new Error(`invalid diff baseline: ${base}`);
  const timeoutMs = opts?.timeoutMs ?? SESSION_DIFF_CAPTURE_TIMEOUT_MS;
  const budget = createGitCaptureBudget(channel, timeoutMs);
  const scope = `-- . ${shq(outboxExcludePathspec())}`;
  try {
    await budget.run(`git add -A ${scope}`).catch(() => undefined);
    let res = await budget.run(`git diff --cached --no-color ${shq(base)} ${scope}`);
    if (res.exit_code !== 0) {
      res = await budget.run(`git diff --no-color ${shq(base)} ${scope}`);
    }
    if (res.exit_code !== 0) {
      throw new Error(`git diff failed (${res.exit_code}): ${errorText(res) || "no output"}`);
    }
    const cut = truncateUtf8Head(res.stdout, SESSION_DIFF_MAX_BYTES);
    return { base, diff: redactSecrets(cut.text), truncated: cut.truncated || res.truncated === true };
  } finally {
    budget.close();
  }
}
