// Fake GitHub API for ENC-1069 pull-request tests. Delegates the
// ENC-808 minting handshake to the shared GitHub fake and serves
// pull-request list/detail routes. Tokens are obvious fakes.

import { fakeGitHubApi, type RecordedGitHubCall } from "./github-fake.js";

export interface FakePullRequest {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string;
  user: { login: string };
  base: { ref: string; sha?: string };
  head: { ref: string; sha: string };
  html_url: string;
}

export interface FakePullFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  previous_filename?: string;
  patch?: string;
}

export interface FakeCheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface FakeReview {
  id?: number;
  user: { login: string };
  state: string;
  body: string;
}

export interface FakeGitHubPrState {
  repo?: string;
  pulls: FakePullRequest[];
  files?: Record<number, FakePullFile[]>;
  checks?: Record<string, FakeCheckRun[]>;
  combinedState?: Record<string, string>;
  reviews?: Record<number, FakeReview[]>;
  comments?: Record<number, { user: { login: string }; body: string }[]>;
  reviewThreads?: Record<number, { isResolved: boolean }[]>;
  mergeStatus?: Record<number, { status: number; body: unknown }>;
  denyChecksPermissions?: boolean;
  failDetailAfterMerge?: boolean;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function pageOf<T>(items: T[], url: string): T[] {
  const parsed = new URL(url);
  const page = Number.parseInt(parsed.searchParams.get("page") ?? "1", 10);
  const perPage = Number.parseInt(parsed.searchParams.get("per_page") ?? "30", 10);
  const size = Number.isFinite(perPage) && perPage > 0 ? perPage : 30;
  const start = (Number.isFinite(page) && page > 0 ? page - 1 : 0) * size;
  return items.slice(start, start + size);
}

export function fakeGitHubPrApi(calls: RecordedGitHubCall[], state: FakeGitHubPrState): typeof fetch {
  const repo = state.repo ?? "shippopotamuslabs/stratum";
  const base = fakeGitHubApi(calls);
  const impl = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const method = init?.method ?? "GET";

    if (u.endsWith("/access_tokens") && state.denyChecksPermissions) {
      let body: unknown = null;
      if (typeof init?.body === "string") body = JSON.parse(init.body);
      const perms = (body as { permissions?: Record<string, string> } | null)?.permissions ?? {};
      if (perms.checks || perms.statuses) {
        calls.push({ url: u, method, authorization: headers.authorization ?? null, body });
        return json(422, { message: "permissions not granted" });
      }
    }

    const pullsList = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\?/);
    const filesMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/files/);
    const reviewsMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/reviews/);
    const commentsMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/issues\/([0-9]+)\/comments/);
    const reviewCommentsMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/comments/);
    const checksMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/commits\/([^/]+)\/check-runs/);
    const statusMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/commits\/([^/]+)\/status$/);
    const mergeMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/merge$/);
    const pullMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)$/);
    const graphql = u.endsWith("/graphql");
    if (
      !pullsList &&
      !filesMatch &&
      !reviewsMatch &&
      !commentsMatch &&
      !reviewCommentsMatch &&
      !checksMatch &&
      !statusMatch &&
      !mergeMatch &&
      !pullMatch &&
      !graphql
    ) {
      return base(url, init);
    }

    let body: unknown = null;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    calls.push({ url: u, method, authorization: headers.authorization ?? null, body });
    const minted = headers.authorization === "Bearer fake-minted-token";
    if (!minted) return json(401, { message: "Bad credentials" });

    if (pullsList) {
      if (pullsList[1] !== repo) return json(404, { message: "Not Found" });
      const parsed = new URL(u);
      const head = parsed.searchParams.get("head") ?? "";
      const branch = head.includes(":") ? head.slice(head.indexOf(":") + 1) : head;
      return json(200, pageOf(state.pulls.filter((pr) => pr.head.ref === branch), u));
    }
    if (filesMatch) return json(200, pageOf(state.files?.[Number(filesMatch[2])] ?? [], u));
    if (reviewsMatch) return json(200, pageOf(state.reviews?.[Number(reviewsMatch[2])] ?? [], u));
    if (commentsMatch) return json(200, pageOf(state.comments?.[Number(commentsMatch[2])] ?? [], u));
    if (reviewCommentsMatch) return json(200, []);
    if (checksMatch) {
      if (state.denyChecksPermissions) return json(403, { message: "Resource not accessible by integration" });
      const runs = state.checks?.[checksMatch[2]] ?? [];
      return json(200, { total_count: runs.length, check_runs: pageOf(runs, u) });
    }
    if (statusMatch) {
      if (state.denyChecksPermissions) return json(403, { message: "Resource not accessible by integration" });
      return json(200, { state: state.combinedState?.[statusMatch[2]] ?? "pending", statuses: [] });
    }
    if (mergeMatch && method === "PUT") {
      const number = Number(mergeMatch[2]);
      const planned = state.mergeStatus?.[number];
      if (planned) return json(planned.status, planned.body);
      const pr = state.pulls.find((item) => item.number === number);
      if (!pr) return json(404, { message: "Not Found" });
      const requestedSha = typeof (body as { sha?: unknown } | null)?.sha === "string" ? (body as { sha: string }).sha : null;
      if (requestedSha === null || requestedSha !== pr.head.sha) {
        return json(409, { message: "Head branch was modified. Review and try the merge again." });
      }
      if (pr.merged || pr.state === "closed" || pr.draft || pr.mergeable === false) {
        return json(405, { message: "Pull Request is not mergeable" });
      }
      pr.merged = true;
      pr.merged_at = "2026-12-20T00:00:00Z";
      pr.state = "closed";
      return json(200, {
        sha: "cccccccccccccccccccccccccccccccccccccccc",
        merged: true,
        message: "Pull Request successfully merged",
      });
    }
    if (pullMatch) {
      const pr = state.pulls.find((item) => item.number === Number(pullMatch[2]));
      if (!pr || pullMatch[1] !== repo) return json(404, { message: "Not Found" });
      if (state.failDetailAfterMerge && pr.merged) return json(500, { message: "detail unavailable" });
      return json(200, pr);
    }
    const vars = asGraphqlVars(body);
    const threads = state.reviewThreads?.[vars.number] ?? [];
    return json(200, {
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: threads,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    });
  };
  return impl as unknown as typeof fetch;
}

function asGraphqlVars(body: unknown): { number: number } {
  const rec = typeof body === "object" && body !== null ? (body as { variables?: { number?: unknown } }) : null;
  return { number: typeof rec?.variables?.number === "number" ? rec.variables.number : 0 };
}

export function samplePull(overrides: Partial<FakePullRequest> = {}): FakePullRequest {
  return {
    number: 12,
    title: "Add session PR viewer",
    body: "Viewer body",
    state: "open",
    draft: false,
    merged: false,
    merged_at: null,
    mergeable: true,
    mergeable_state: "clean",
    user: { login: "tenant-a-bot" },
    base: { ref: "main", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    head: { ref: "cursor/session-work", sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    html_url: "https://github.com/shippopotamuslabs/stratum/pull/12",
    ...overrides,
  };
}
