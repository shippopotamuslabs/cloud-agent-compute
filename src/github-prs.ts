// GitHub pull-request proxy helpers (ENC-1069). The daemon mints a
// repository-scoped installation token, calls GitHub, and returns
// tenant-safe JSON. Tokens, Authorization headers, and GitHub error
// bodies never leave this module.

import { redactSecrets } from "./script-safety.js";
import { isRepositorySlug } from "./vault.js";

export const GITHUB_PR_PERMISSIONS: Record<string, string> = {
  contents: "read",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
};

export const GITHUB_PR_FALLBACK_PERMISSIONS: Record<string, string> = {
  contents: "read",
  pull_requests: "write",
};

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

interface GitHubJson {
  status: number;
  body: unknown;
}

function apiUrlOf(opts: GitHubPrClientOptions): string {
  return (opts.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
}

function fetchOf(opts: GitHubPrClientOptions): typeof fetch {
  return opts.fetchFn ?? fetch;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    authorization: "Bearer " + token,
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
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
  if (pr.draft === true) return "draft";
  return pr.state === "closed" ? "closed" : "open";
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

async function githubJson(
  opts: GitHubPrClientOptions,
  token: string,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<GitHubJson> {
  const fetchFn = fetchOf(opts);
  const headers = githubHeaders(token);
  if (init?.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetchFn(`${apiUrlOf(opts)}${path}`, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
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
  const { status, body } = await githubJson(
    opts,
    token,
    `/repos/${repo}/pulls?state=all&head=${head}&per_page=100`,
  );
  if (status !== 200 || !Array.isArray(body)) {
    throw new SessionPullRequestError("github_failed", "github request failed");
  }
  const out: SessionPullRequestSummary[] = [];
  for (const item of body) {
    const summary = summarizePullRequest(item);
    if (summary && pullRequestBelongsToSession(summary, repo, headBranch)) out.push(summary);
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
