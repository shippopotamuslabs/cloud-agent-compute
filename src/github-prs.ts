// GitHub pull-request proxy helpers (ENC-1069). The daemon mints a
// repository-scoped installation token, calls GitHub, and returns
// tenant-safe JSON. Tokens, Authorization headers, and GitHub error
// bodies never leave this module.

import { truncateUtf8Head } from "./git-capture.js";
import { redactSecrets } from "./script-safety.js";
import { githubApiHeaders, isRepositorySlug, normalizeGitHubApiUrl, resolveGitHubFetchFn } from "./vault.js";

/** Read-only grants for listing pull requests. */
export const GITHUB_PR_READ_PERMISSIONS: Record<string, string> = {
  pull_requests: "read",
};

/** Read grants for PR detail: pulls plus checks and commit statuses. */
export const GITHUB_PR_DETAIL_PERMISSIONS: Record<string, string> = {
  pull_requests: "read",
  checks: "read",
  statuses: "read",
};

/** Per-file patch cap, matching the working-diff safety pattern (ENC-1066). */
export const PULL_REQUEST_FILE_MAX_BYTES = 64 * 1024;
/** Total patch payload cap across every file in one PR detail response. */
export const PULL_REQUEST_TOTAL_MAX_BYTES = 512 * 1024;
/** PR body cap. Longer bodies truncate and set body_truncated. */
export const PULL_REQUEST_BODY_MAX_BYTES = 64 * 1024;
const PULL_REQUEST_FILE_PAGE_CAP = 3;
const LIST_PAGE_CAP = 10;
const DETAIL_PAGE_CAP = 5;
const GITHUB_FETCH_TIMEOUT_MS = 15_000;
const GITHUB_BODY_MAX_BYTES = 2 * 1024 * 1024;

/** Write grants for merge, plus the reads needed to refresh detail afterward. */
export const GITHUB_PR_MERGE_PERMISSIONS: Record<string, string> = {
  contents: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
};

export const GITHUB_PR_MERGE_FALLBACK_PERMISSIONS: Record<string, string> = {
  contents: "write",
  pull_requests: "write",
};

export type PullRequestMergeMethod = "merge" | "squash" | "rebase";

export function parseMergeMethod(value: unknown): PullRequestMergeMethod | null {
  if (value === undefined || value === null || value === "") return "squash";
  if (value === "merge" || value === "squash" || value === "rebase") return value;
  return null;
}

export type SessionPullRequestErrorCode =
  | "unknown_session"
  | "unknown_pull_request"
  | "no_repository"
  | "no_installation"
  | "minting_unconfigured"
  | "no_head_branch"
  | "github_failed"
  | "not_mergeable";

export class SessionPullRequestError extends Error {
  readonly code: SessionPullRequestErrorCode;
  constructor(code: SessionPullRequestErrorCode, message: string) {
    super(message);
    this.name = "SessionPullRequestError";
    this.code = code;
  }
}

export type PullRequestState = "open" | "closed" | "merged" | "draft";

export interface SessionPullRequestSummary {
  number: number;
  title: string;
  state: PullRequestState;
  draft: boolean;
  merged: boolean;
  html_url: string;
  author: string;
  base_ref: string;
  head_ref: string;
  head_sha: string;
}

export interface SessionPullRequestList {
  session_id: string;
  repo: string;
  head_branch: string;
  pull_requests: SessionPullRequestSummary[];
}

export interface GitHubPrClientOptions {
  apiUrl?: string;
  fetchFn?: typeof fetch;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function loginOf(user: unknown): string {
  const rec = asRecord(user);
  return asString(rec?.login) ?? "";
}

export function parsePullRequestNumber(raw: string): number | null {
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) return null;
  return Number.parseInt(raw, 10);
}

export function pullRequestStateOf(pr: Record<string, unknown>): PullRequestState {
  if (pr.merged === true || (typeof pr.merged_at === "string" && pr.merged_at !== "")) return "merged";
  if (pr.state === "closed") return "closed";
  if (pr.draft === true) return "draft";
  return "open";
}

export function summarizePullRequest(raw: unknown): SessionPullRequestSummary | null {
  const pr = asRecord(raw);
  if (!pr) return null;
  const number = asNumber(pr.number);
  const title = asString(pr.title);
  const htmlUrl = asString(pr.html_url);
  const base = asRecord(pr.base);
  const head = asRecord(pr.head);
  const baseRef = asString(base?.ref);
  const headRef = asString(head?.ref);
  const headSha = asString(head?.sha);
  if (number === null || title === null || htmlUrl === null || !baseRef || !headRef || !headSha) return null;
  const state = pullRequestStateOf(pr);
  return {
    number,
    title: redactSecrets(title).slice(0, 1024),
    state,
    draft: pr.draft === true,
    merged: state === "merged",
    html_url: htmlUrl,
    author: loginOf(pr.user),
    base_ref: baseRef,
    head_ref: headRef,
    head_sha: headSha,
  };
}

export function pullRequestBelongsToSession(
  summary: SessionPullRequestSummary,
  repo: string,
  headBranch: string,
): boolean {
  if (!isRepositorySlug(repo)) return false;
  return summary.head_ref === headBranch;
}

async function readBoundedText(res: Response): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let used = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    used += value.byteLength;
    if (used > GITHUB_BODY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new SessionPullRequestError("github_failed", "github request failed");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

async function githubJson(
  opts: GitHubPrClientOptions,
  token: string,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; body: unknown }> {
  const fetchFn = resolveGitHubFetchFn(opts.fetchFn);
  let res: Response;
  try {
    res = await fetchFn(`${normalizeGitHubApiUrl(opts.apiUrl)}${path}`, {
      method: init?.method ?? "GET",
      headers: githubApiHeaders(token, { jsonContentType: init?.body !== undefined }),
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new SessionPullRequestError("github_failed", "github request failed");
  }
  let body: unknown = null;
  const text = await readBoundedText(res);
  if (text !== "") {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = null;
    }
  }
  return { status: res.status, body };
}

export async function listPullRequestsForHead(
  opts: GitHubPrClientOptions,
  token: string,
  repo: string,
  headBranch: string,
): Promise<SessionPullRequestSummary[]> {
  if (!isRepositorySlug(repo)) {
    throw new SessionPullRequestError("no_repository", "session has no bound repository");
  }
  const owner = repo.split("/")[0];
  const head = encodeURIComponent(`${owner}:${headBranch}`);
  const out: SessionPullRequestSummary[] = [];
  for (let page = 1; page <= LIST_PAGE_CAP; page++) {
    const { status, body } = await githubJson(
      opts,
      token,
      `/repos/${repo}/pulls?state=all&head=${head}&per_page=100&page=${page}`,
    );
    if (status !== 200 || !Array.isArray(body)) {
      throw new SessionPullRequestError("github_failed", "github request failed");
    }
    for (const item of body) {
      const summary = summarizePullRequest(item);
      if (summary && pullRequestBelongsToSession(summary, repo, headBranch)) out.push(summary);
    }
    if (body.length < 100) break;
  }
  return out;
}

export async function fetchPullRequestRaw(
  opts: GitHubPrClientOptions,
  token: string,
  repo: string,
  number: number,
): Promise<Record<string, unknown>> {
  const { status, body } = await githubJson(opts, token, `/repos/${repo}/pulls/${number}`);
  if (status === 404) {
    throw new SessionPullRequestError("unknown_pull_request", "unknown pull request");
  }
  const rec = asRecord(body);
  if (status !== 200 || !rec) {
    throw new SessionPullRequestError("github_failed", "github request failed");
  }
  return rec;
}

export type PullRequestFileStatus = "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
export type ChecksOverall = "none" | "pending" | "passing" | "failing";
export type ReviewDecision = "none" | "approved" | "changes_requested" | "review_required" | "commented";
export type MergeBlockReason =
  | "draft"
  | "conflicts"
  | "checks_failing"
  | "review_required"
  | "changes_requested"
  | "behind"
  | "unstable"
  | "closed"
  | "already_merged"
  | "unknown";

export interface SessionPullRequestFile {
  path: string;
  old_path: string | null;
  status: PullRequestFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  diff: string;
  truncated: boolean;
}

export interface SessionPullRequestCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface SessionPullRequestReview {
  id: number | null;
  author: string;
  state: string;
  body: string;
}

export interface SessionPullRequestDetail extends SessionPullRequestSummary {
  session_id: string;
  repo: string;
  body: string;
  body_truncated: boolean;
  body_max_bytes: number;
  base_sha: string;
  mergeable: boolean | null;
  mergeable_state: string;
  merge_block_reason: MergeBlockReason | null;
  checks: {
    overall: ChecksOverall;
    available: boolean;
    truncated: boolean;
    runs: SessionPullRequestCheckRun[];
  };
  review: {
    decision: ReviewDecision;
    conversation_count: number;
    unresolved_conversation_count: number | null;
    reviews: SessionPullRequestReview[];
  };
  truncated: boolean;
  file_max_bytes: number;
  total_max_bytes: number;
  files: SessionPullRequestFile[];
}

function fileStatusOf(raw: string | null): PullRequestFileStatus {
  switch (raw) {
    case "added":
    case "removed":
    case "modified":
    case "renamed":
    case "copied":
    case "changed":
    case "unchanged":
      return raw;
    default:
      return "modified";
  }
}

function capText(raw: string, maxBytes: number): { text: string; truncated: boolean } {
  return truncateUtf8Head(redactSecrets(raw), maxBytes);
}

async function githubArray(
  opts: GitHubPrClientOptions,
  token: string,
  path: string,
): Promise<{ status: number; items: unknown[] }> {
  const { status, body } = await githubJson(opts, token, path);
  return { status, items: Array.isArray(body) ? body : [] };
}

async function githubPagedArray(
  opts: GitHubPrClientOptions,
  token: string,
  path: string,
): Promise<{ items: unknown[]; truncated: boolean }> {
  const items: unknown[] = [];
  const join = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= DETAIL_PAGE_CAP; page++) {
    const { status, items: pageItems } = await githubArray(opts, token, `${path}${join}per_page=100&page=${page}`);
    if (status !== 200) throw new SessionPullRequestError("github_failed", "github request failed");
    items.push(...pageItems);
    if (pageItems.length < 100) return { items, truncated: false };
  }
  return { items, truncated: true };
}

function overallFromRuns(runs: SessionPullRequestCheckRun[], combined: string | null): ChecksOverall {
  if (runs.length === 0 && (combined === null || combined === "")) return "none";
  const failing = new Set(["failure", "timed_out", "action_required", "startup_failure", "cancelled", "error", "stale"]);
  const passing = new Set(["success", "skipped", "neutral"]);
  if (combined === "failure" || combined === "error") return "failing";
  if (runs.some((run) => run.conclusion !== null && failing.has(run.conclusion))) return "failing";
  if (combined === "pending") return "pending";
  if (runs.some((run) => run.status !== "completed")) return "pending";
  if (runs.some((run) => run.conclusion === null || !passing.has(run.conclusion))) return "pending";
  if (runs.length === 0 && combined === "success") return "passing";
  if (runs.length === 0) return "none";
  return "passing";
}

function latestReviewDecision(reviews: SessionPullRequestReview[], mergeableState: string): ReviewDecision {
  const latest = new Map<string, string>();
  for (const review of reviews) {
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    const key = review.author !== "" ? review.author : `id:${review.id ?? latest.size}`;
    latest.set(key, review.state);
  }
  const states = [...latest.values()];
  if (states.includes("CHANGES_REQUESTED")) return "changes_requested";
  if (states.includes("APPROVED")) return "approved";
  if (mergeableState === "blocked") return "review_required";
  if (reviews.length > 0) return "commented";
  return "none";
}

export function mergeBlockReasonOf(
  state: PullRequestState,
  mergeable: boolean | null,
  mergeableState: string,
  checks: ChecksOverall,
  review: ReviewDecision,
): MergeBlockReason | null {
  if (state === "merged") return "already_merged";
  if (state === "closed") return "closed";
  if (state === "draft" || mergeableState === "draft") return "draft";
  if (mergeableState === "dirty" || mergeable === false) return "conflicts";
  if (mergeableState === "behind") return "behind";
  if (review === "changes_requested") return "changes_requested";
  if (checks === "failing") return "checks_failing";
  if (review === "review_required" || mergeableState === "blocked") return "review_required";
  if (mergeableState === "unstable") return "unstable";
  if (mergeable === true) return null;
  return "unknown";
}

async function loadPullFiles(
  opts: GitHubPrClientOptions,
  token: string,
  repo: string,
  number: number,
): Promise<{ files: SessionPullRequestFile[]; truncated: boolean }> {
  const files: SessionPullRequestFile[] = [];
  let used = 0;
  let truncated = false;
  for (let page = 1; page <= PULL_REQUEST_FILE_PAGE_CAP; page++) {
    const { status, items } = await githubArray(
      opts,
      token,
      `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
    );
    if (status !== 200) throw new SessionPullRequestError("github_failed", "github request failed");
    for (const item of items) {
      const rec = asRecord(item);
      const path = asString(rec?.filename);
      if (!rec || !path) continue;
      const patch = asString(rec.patch);
      const additions = asNumber(rec.additions) ?? 0;
      const deletions = asNumber(rec.deletions) ?? 0;
      const missingPatch = patch === null;
      const patchText = patch ?? "";
      const remaining = Math.max(0, PULL_REQUEST_TOTAL_MAX_BYTES - used);
      const cap = Math.min(PULL_REQUEST_FILE_MAX_BYTES, remaining);
      const capped = cap === 0 ? { text: "", truncated: patchText.length > 0 || missingPatch } : capText(patchText, cap);
      const fileTruncated = capped.truncated || (missingPatch && (additions > 0 || deletions > 0));
      used += Buffer.byteLength(capped.text, "utf8");
      if (fileTruncated) truncated = true;
      files.push({
        path,
        old_path: asString(rec.previous_filename),
        status: fileStatusOf(asString(rec.status)),
        additions,
        deletions,
        binary: missingPatch && additions === 0 && deletions === 0 && asString(rec.status) !== "renamed",
        diff: capped.text,
        truncated: fileTruncated,
      });
    }
    if (items.length < 100) break;
    if (page === PULL_REQUEST_FILE_PAGE_CAP) truncated = true;
  }
  return { files, truncated };
}

async function loadCheckRuns(
  opts: GitHubPrClientOptions,
  token: string,
  repo: string,
  sha: string,
): Promise<{ status: number; runs: SessionPullRequestCheckRun[]; truncated: boolean }> {
  const runs: SessionPullRequestCheckRun[] = [];
  let lastStatus = 0;
  for (let page = 1; page <= DETAIL_PAGE_CAP; page++) {
    const { status, body } = await githubJson(
      opts,
      token,
      `/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
    );
    lastStatus = status;
    if (status !== 200) return { status, runs, truncated: false };
    const payload = asRecord(body);
    const list = Array.isArray(payload?.check_runs) ? payload.check_runs : [];
    for (const item of list) {
      const rec = asRecord(item);
      const name = asString(rec?.name);
      if (!rec || !name) continue;
      runs.push({
        name,
        status: asString(rec.status) ?? "queued",
        conclusion: asString(rec.conclusion),
      });
    }
    const total = asNumber(payload?.total_count);
    if (list.length < 100 || (total !== null && runs.length >= total)) {
      return { status, runs, truncated: false };
    }
  }
  return { status: lastStatus, runs, truncated: true };
}

async function loadUnresolvedThreadCount(
  opts: GitHubPrClientOptions,
  token: string,
  repo: string,
  number: number,
): Promise<number | null> {
  const [owner, name] = repo.split("/");
  let unresolved = 0;
  let cursor: string | null = null;
  for (let page = 0; page < DETAIL_PAGE_CAP; page++) {
    const { status, body } = await githubJson(opts, token, "/graphql", {
      method: "POST",
      body: {
        query:
          "query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){nodes{isResolved}pageInfo{hasNextPage endCursor}}}}}",
        variables: { owner, name, number, cursor },
      },
    });
    if (status !== 200) return null;
    const data = asRecord(asRecord(body)?.data);
    const threads = asRecord(asRecord(asRecord(data?.repository)?.pullRequest)?.reviewThreads);
    const nodes = Array.isArray(threads?.nodes) ? threads.nodes : null;
    if (!nodes) return null;
    for (const node of nodes) {
      if (asRecord(node)?.isResolved === false) unresolved += 1;
    }
    const pageInfo = asRecord(threads?.pageInfo);
    if (pageInfo?.hasNextPage !== true) return unresolved;
    cursor = asString(pageInfo.endCursor);
    if (!cursor) return unresolved;
  }
  return unresolved;
}

export async function fetchSessionPullRequestDetail(
  opts: GitHubPrClientOptions,
  token: string,
  sessionId: string,
  repo: string,
  headBranch: string,
  number: number,
): Promise<SessionPullRequestDetail> {
  const raw = await fetchPullRequestRaw(opts, token, repo, number);
  const summary = summarizePullRequest(raw);
  if (!summary || !pullRequestBelongsToSession(summary, repo, headBranch)) {
    throw new SessionPullRequestError("unknown_pull_request", "unknown pull request");
  }
  const bodyCap = capText(asString(raw.body) ?? "", PULL_REQUEST_BODY_MAX_BYTES);
  const base = asRecord(raw.base);
  const mergeable = typeof raw.mergeable === "boolean" ? raw.mergeable : null;
  const mergeableState = asString(raw.mergeable_state) ?? "unknown";

  const filesLoaded = await loadPullFiles(opts, token, repo, number);
  const reviewsLoaded = await githubPagedArray(opts, token, `/repos/${repo}/pulls/${number}/reviews`);
  const reviews: SessionPullRequestReview[] = [];
  for (const item of reviewsLoaded.items) {
    const rec = asRecord(item);
    if (!rec) continue;
    reviews.push({
      id: asNumber(rec.id),
      author: loginOf(rec.user),
      state: asString(rec.state) ?? "",
      body: capText(asString(rec.body) ?? "", 4096).text,
    });
  }

  const issueComments = await githubPagedArray(opts, token, `/repos/${repo}/issues/${number}/comments`);
  const reviewComments = await githubPagedArray(opts, token, `/repos/${repo}/pulls/${number}/comments`);
  const conversationCount = issueComments.items.length + reviewComments.items.length;
  const unresolved = await loadUnresolvedThreadCount(opts, token, repo, number);

  const checksLoaded = await loadCheckRuns(opts, token, repo, summary.head_sha);
  const statusRes = await githubJson(opts, token, `/repos/${repo}/commits/${summary.head_sha}/status`);
  const checksAvailable = checksLoaded.status === 200 || statusRes.status === 200;
  const combined = statusRes.status === 200 ? asString(asRecord(statusRes.body)?.state) : null;
  const overall = checksAvailable ? overallFromRuns(checksLoaded.runs, combined) : "none";
  const decision = latestReviewDecision(reviews, mergeableState);
  const truncated =
    filesLoaded.truncated || reviewsLoaded.truncated || issueComments.truncated || reviewComments.truncated || checksLoaded.truncated;

  return {
    ...summary,
    session_id: sessionId,
    repo,
    body: bodyCap.text,
    body_truncated: bodyCap.truncated,
    body_max_bytes: PULL_REQUEST_BODY_MAX_BYTES,
    base_sha: asString(base?.sha) ?? "",
    mergeable,
    mergeable_state: mergeableState,
    merge_block_reason: mergeBlockReasonOf(summary.state, mergeable, mergeableState, overall, decision),
    checks: { overall, available: checksAvailable, truncated: checksLoaded.truncated, runs: checksLoaded.runs },
    review: {
      decision,
      conversation_count: conversationCount,
      unresolved_conversation_count: unresolved,
      reviews,
    },
    truncated,
    file_max_bytes: PULL_REQUEST_FILE_MAX_BYTES,
    total_max_bytes: PULL_REQUEST_TOTAL_MAX_BYTES,
    files: filesLoaded.files,
  };
}

export interface SessionPullRequestMergeResult {
  ok: true;
  merged: boolean;
  sha: string | null;
  message: string;
  pull_request: SessionPullRequestDetail;
}

export async function mergeSessionPullRequest(
  opts: GitHubPrClientOptions,
  token: string,
  sessionId: string,
  repo: string,
  headBranch: string,
  number: number,
  mergeMethod: PullRequestMergeMethod,
): Promise<SessionPullRequestMergeResult> {
  const before = await fetchSessionPullRequestDetail(opts, token, sessionId, repo, headBranch, number);
  if (before.merge_block_reason !== null || before.mergeable !== true || before.state !== "open") {
    throw new SessionPullRequestError("not_mergeable", "pull request is not mergeable");
  }
  const { status, body } = await githubJson(opts, token, `/repos/${repo}/pulls/${number}/merge`, {
    method: "PUT",
    body: { merge_method: mergeMethod, sha: before.head_sha },
  });
  if (status === 404) {
    throw new SessionPullRequestError("unknown_pull_request", "unknown pull request");
  }
  if (status === 405) {
    throw new SessionPullRequestError("not_mergeable", "pull request is not mergeable");
  }
  if (status === 409) {
    throw new SessionPullRequestError("not_mergeable", "pull request merge conflict");
  }
  const rec = asRecord(body);
  if (status !== 200 || rec?.merged !== true) {
    throw new SessionPullRequestError("github_failed", "github request failed");
  }
  let pull_request: SessionPullRequestDetail;
  try {
    pull_request = await fetchSessionPullRequestDetail(opts, token, sessionId, repo, headBranch, number);
  } catch {
    pull_request = { ...before, state: "merged", merged: true, merge_block_reason: "already_merged" };
  }
  return {
    ok: true,
    merged: true,
    sha: asString(rec.sha),
    message: "Pull Request successfully merged",
    pull_request,
  };
}

/** Read-only grant for listing repository branches (CAC-120). */
export const GITHUB_BRANCH_READ_PERMISSIONS: Record<string, string> = {
  contents: "read",
};

export type EnvironmentBranchErrorCode =
  | "unknown_environment"
  | "no_repository"
  | "no_installation"
  | "minting_unconfigured"
  | "github_failed";

export class EnvironmentBranchError extends Error {
  readonly code: EnvironmentBranchErrorCode;
  constructor(code: EnvironmentBranchErrorCode, message: string) {
    super(message);
    this.name = "EnvironmentBranchError";
    this.code = code;
  }
}

export interface RepositoryBranchSummary {
  name: string;
  sha: string;
  protected: boolean;
}

export interface EnvironmentBranchList {
  environment: string;
  repo: string;
  default_branch: string | null;
  branches: RepositoryBranchSummary[];
}

export async function listRepositoryBranches(
  opts: GitHubPrClientOptions,
  token: string,
  repo: string,
): Promise<{ default_branch: string | null; branches: RepositoryBranchSummary[] }> {
  if (!isRepositorySlug(repo)) {
    throw new EnvironmentBranchError("no_repository", "environment has no bound repository");
  }
  let defaultBranch: string | null = null;
  try {
    const meta = await githubJson(opts, token, `/repos/${repo}`);
    const metaRec = asRecord(meta.body);
    if (meta.status === 200 && metaRec) {
      const candidate = asString(metaRec.default_branch);
      if (candidate && candidate.trim() !== "") defaultBranch = candidate;
    }
  } catch (err) {
    if (err instanceof SessionPullRequestError) {
      throw new EnvironmentBranchError("github_failed", "github request failed");
    }
    throw err;
  }

  const branches: RepositoryBranchSummary[] = [];
  for (let page = 1; page <= LIST_PAGE_CAP; page++) {
    let res: { status: number; body: unknown };
    try {
      res = await githubJson(opts, token, `/repos/${repo}/branches?per_page=100&page=${page}`);
    } catch (err) {
      if (err instanceof SessionPullRequestError) {
        throw new EnvironmentBranchError("github_failed", "github request failed");
      }
      throw err;
    }
    if (res.status !== 200 || !Array.isArray(res.body)) {
      throw new EnvironmentBranchError("github_failed", "github request failed");
    }
    for (const item of res.body) {
      const rec = asRecord(item);
      const name = asString(rec?.name);
      const commit = asRecord(rec?.commit);
      const sha = asString(commit?.sha);
      if (!name || !sha) continue;
      branches.push({
        name,
        sha,
        protected: rec?.protected === true,
      });
    }
    if (res.body.length < 100) break;
  }

  branches.sort((a, b) => {
    if (defaultBranch !== null) {
      if (a.name === defaultBranch && b.name !== defaultBranch) return -1;
      if (b.name === defaultBranch && a.name !== defaultBranch) return 1;
    }
    return a.name.localeCompare(b.name);
  });

  return { default_branch: defaultBranch, branches };
}
