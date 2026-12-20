// Fake GitHub API for ENC-1069 pull-request proxy tests. Serves the
// ENC-808 minting handshake plus pull-request list/detail/files/checks
// and merge. Tokens in this fake are obvious fakes.

import { FAKE_GITHUB_INSTALLATIONS, type RecordedGitHubCall } from "./github-fake.js";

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
  user: { login: string };
  state: string;
  body: string;
}

export interface FakeGitHubPrState {
  repo?: string;
  repoId?: number;
  pulls: FakePullRequest[];
  files?: Record<number, FakePullFile[]>;
  checks?: Record<string, FakeCheckRun[]>;
  combinedState?: Record<string, string>;
  reviews?: Record<number, FakeReview[]>;
  comments?: Record<number, { user: { login: string }; body: string }[]>;
  mergeStatus?: Record<number, { status: number; body: unknown }>;
  denyChecksPermissions?: boolean;
  inaccessibleRepos?: Set<string>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function fakeGitHubPrApi(calls: RecordedGitHubCall[], state: FakeGitHubPrState): typeof fetch {
  const repo = state.repo ?? "shippopotamuslabs/stratum";
  const repoId = state.repoId ?? 4242;
  const impl = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const respond = (): Response => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown = null;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    calls.push({ url: u, method: init?.method ?? "GET", authorization: headers.authorization ?? null, body });

    const installation = u.match(/\/app\/installations\/([^/]+)(\/access_tokens)?$/);
    if (installation && !installation[2]) {
      const known = FAKE_GITHUB_INSTALLATIONS[installation[1]];
      if (!known) return json(404, { message: "Not Found" });
      return json(200, {
        id: Number(installation[1]),
        account: { login: known.login, id: known.id },
        suspended_at: known.suspended ? "2026-12-06T00:00:00Z" : null,
      });
    }
    if (installation && installation[2]) {
      const known = FAKE_GITHUB_INSTALLATIONS[installation[1]];
      if (!known || known.suspended) return json(404, { message: "Not Found" });
      const perms = (body as { permissions?: Record<string, string> } | null)?.permissions ?? {};
      if (state.denyChecksPermissions && (perms.checks || perms.statuses)) {
        return json(422, { message: "permissions not granted" });
      }
      const restricted = (body as { repository_ids?: unknown } | null)?.repository_ids !== undefined;
      return json(201, {
        token: restricted ? "fake-minted-token" : "fake-broad-token",
        expires_at: "2026-12-06T18:00:00Z",
      });
    }

    const repoMatch = u.match(/\/repos\/([^/]+\/[^/?]+)$/);
    if (repoMatch) {
      if (headers.authorization !== "Bearer fake-broad-token") return json(401, { message: "Bad credentials" });
      if (state.inaccessibleRepos?.has(repoMatch[1]) || repoMatch[1] !== repo) return json(404, { message: "Not Found" });
      return json(200, { id: repoId });
    }

    const minted = headers.authorization === "Bearer fake-minted-token";
    const pullsList = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\?/);
    if (pullsList) {
      if (!minted) return json(401, { message: "Bad credentials" });
      if (pullsList[1] !== repo) return json(404, { message: "Not Found" });
      const parsed = new URL(u);
      const head = parsed.searchParams.get("head") ?? "";
      const branch = head.includes(":") ? head.slice(head.indexOf(":") + 1) : head;
      return json(200, state.pulls.filter((pr) => pr.head.ref === branch));
    }

    const mergeMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/merge$/);
    if (mergeMatch && (init?.method ?? "GET") === "PUT") {
      if (!minted) return json(401, { message: "Bad credentials" });
      const number = Number(mergeMatch[2]);
      const planned = state.mergeStatus?.[number];
      if (planned) return json(planned.status, planned.body);
      const pr = state.pulls.find((item) => item.number === number);
      if (!pr) return json(404, { message: "Not Found" });
      if (pr.merged || pr.state === "closed" || pr.draft || pr.mergeable === false) {
        return json(405, { message: "Pull Request is not mergeable" });
      }
      pr.merged = true;
      pr.merged_at = "2026-12-20T00:00:00Z";
      pr.state = "closed";
      return json(200, { sha: "cccccccccccccccccccccccccccccccccccccccc", merged: true, message: "Pull Request successfully merged" });
    }

    const filesMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/files/);
    if (filesMatch) {
      if (!minted) return json(401, { message: "Bad credentials" });
      return json(200, state.files?.[Number(filesMatch[2])] ?? []);
    }
    const reviewsMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)\/reviews/);
    if (reviewsMatch) {
      if (!minted) return json(401, { message: "Bad credentials" });
      return json(200, state.reviews?.[Number(reviewsMatch[2])] ?? []);
    }
    const commentsMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/issues\/([0-9]+)\/comments/);
    if (commentsMatch) {
      if (!minted) return json(401, { message: "Bad credentials" });
      return json(200, state.comments?.[Number(commentsMatch[2])] ?? []);
    }
    const checksMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/commits\/([^/]+)\/check-runs/);
    if (checksMatch) {
      if (!minted) return json(401, { message: "Bad credentials" });
      if (state.denyChecksPermissions) return json(403, { message: "Resource not accessible by integration" });
      return json(200, { total_count: (state.checks?.[checksMatch[2]] ?? []).length, check_runs: state.checks?.[checksMatch[2]] ?? [] });
    }
    const statusMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/commits\/([^/]+)\/status$/);
    if (statusMatch) {
      if (!minted) return json(401, { message: "Bad credentials" });
      if (state.denyChecksPermissions) return json(403, { message: "Resource not accessible by integration" });
      return json(200, { state: state.combinedState?.[statusMatch[2]] ?? "pending", statuses: [] });
    }
    const pullMatch = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\/([0-9]+)$/);
    if (pullMatch) {
      if (!minted) return json(401, { message: "Bad credentials" });
      const pr = state.pulls.find((item) => item.number === Number(pullMatch[2]));
      if (!pr || pullMatch[1] !== repo) return json(404, { message: "Not Found" });
      return json(200, pr);
    }
    return json(404, { message: "unexpected" });
    };
    return Promise.resolve(respond());
  };
  return impl as unknown as typeof fetch;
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
