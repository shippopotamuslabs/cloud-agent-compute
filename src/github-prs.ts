// GitHub pull-request list helpers (ENC-1069). The daemon mints a
// repository-scoped installation token, calls GitHub, and returns
// tenant-safe JSON. Tokens, Authorization headers, and GitHub error
// bodies never leave this module.

import { redactSecrets } from "./script-safety.js";
import { githubApiHeaders, isRepositorySlug, normalizeGitHubApiUrl, resolveGitHubFetchFn } from "./vault.js";

/** Read-only grants for listing pull requests. Merge uses a separate write mint. */
export const GITHUB_PR_READ_PERMISSIONS: Record<string, string> = {
  pull_requests: "read",
};

export type SessionPullRequestErrorCode =
  | "unknown_session"
  | "no_repository"
  | "no_installation"
  | "minting_unconfigured"
  | "no_head_branch"
  | "github_failed";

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

const LIST_PAGE_CAP = 10;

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

async function githubJson(opts: GitHubPrClientOptions, token: string, path: string): Promise<{ status: number; body: unknown }> {
  const fetchFn = resolveGitHubFetchFn(opts.fetchFn);
  let res: Response;
  try {
    res = await fetchFn(`${normalizeGitHubApiUrl(opts.apiUrl)}${path}`, {
      headers: githubApiHeaders(token),
    });
  } catch {
    throw new SessionPullRequestError("github_failed", "github request failed");
  }
  let body: unknown = null;
  const text = await res.text();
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
