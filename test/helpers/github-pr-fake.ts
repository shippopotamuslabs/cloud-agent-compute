// Fake GitHub API for ENC-1069 pull-request list tests. Delegates
// the ENC-808 minting handshake to the shared GitHub fake and
// serves only the pull-request list route. Tokens are obvious fakes.

import { fakeGitHubApi, type RecordedGitHubCall } from "./github-fake.js";

export interface FakePullRequest {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  draft?: boolean;
  merged?: boolean;
  merged_at?: string | null;
  user: { login: string };
  base: { ref: string; sha?: string };
  head: { ref: string; sha: string };
  html_url: string;
}

export interface FakeGitHubPrState {
  repo?: string;
  pulls: FakePullRequest[];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export function fakeGitHubPrApi(calls: RecordedGitHubCall[], state: FakeGitHubPrState): typeof fetch {
  const repo = state.repo ?? "shippopotamuslabs/stratum";
  const base = fakeGitHubApi(calls);
  const impl = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const pullsList = u.match(/\/repos\/([^/]+\/[^/?]+)\/pulls\?/);
    if (!pullsList) return base(url, init);

    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: u, method: init?.method ?? "GET", authorization: headers.authorization ?? null, body: null });
    if (headers.authorization !== "Bearer fake-minted-token") return json(401, { message: "Bad credentials" });
    if (pullsList[1] !== repo) return json(404, { message: "Not Found" });
    const parsed = new URL(u);
    const head = parsed.searchParams.get("head") ?? "";
    const branch = head.includes(":") ? head.slice(head.indexOf(":") + 1) : head;
    const page = Number.parseInt(parsed.searchParams.get("page") ?? "1", 10);
    const perPage = Number.parseInt(parsed.searchParams.get("per_page") ?? "30", 10);
    const matched = state.pulls.filter((pr) => pr.head.ref === branch);
    const start = (Number.isFinite(page) && page > 0 ? page - 1 : 0) * (Number.isFinite(perPage) && perPage > 0 ? perPage : 30);
    return json(200, matched.slice(start, start + (Number.isFinite(perPage) && perPage > 0 ? perPage : 30)));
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
    user: { login: "tenant-a-bot" },
    base: { ref: "main", sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    head: { ref: "cursor/session-work", sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
    html_url: "https://github.com/shippopotamuslabs/stratum/pull/12",
    ...overrides,
  };
}
