// Shared fake GitHub API for ENC-808 suites: records calls and
// routes per installation id. 987 is the operator config
// installation, 555/666 are tenant installations, 999 is suspended,
// anything else is unknown (404 on both the installation lookup and
// access_tokens). Repository lookups accept only the broad token,
// exactly like real GitHub.

export interface RecordedGitHubCall {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
}

export const FAKE_GITHUB_INSTALLATIONS: Record<string, { login: string; id: number; suspended?: boolean }> = {
  "987": { login: "shippopotamuslabs", id: 111 },
  "555": { login: "tenant-a-org", id: 777 },
  "666": { login: "tenant-b-org", id: 888 },
  "999": { login: "suspended-org", id: 999, suspended: true },
};

export function fakeGitHubApi(calls: RecordedGitHubCall[], opts?: { revoked?: Set<string> }): typeof fetch {
  const impl = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = String(url);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    let body: unknown = null;
    if (typeof init?.body === "string") body = JSON.parse(init.body);
    calls.push({ url: u, method: init?.method ?? "GET", authorization: headers.authorization ?? null, body });
    const installation = u.match(/\/app\/installations\/([^/]+)(\/access_tokens)?$/);
    if (installation && !installation[2]) {
      const known = FAKE_GITHUB_INSTALLATIONS[installation[1]];
      if (!known) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      return new Response(
        JSON.stringify({
          id: Number(installation[1]),
          account: { login: known.login, id: known.id },
          suspended_at: known.suspended ? "2026-12-06T00:00:00Z" : null,
        }),
        { status: 200 },
      );
    }
    if (u.endsWith("/repos/shippopotamuslabs/stratum")) {
      if (headers.authorization !== "Bearer " + "fake-broad-token") {
        return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401 });
      }
      return new Response(JSON.stringify({ id: 4242 }), { status: 200 });
    }
    if (installation && installation[2]) {
      const known = FAKE_GITHUB_INSTALLATIONS[installation[1]];
      if (!known || known.suspended || opts?.revoked?.has(installation[1])) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      const restricted = (body as { repository_ids?: unknown } | null)?.repository_ids !== undefined;
      return new Response(
        JSON.stringify({
          token: restricted ? "fake-minted-token" : "fake-broad-token",
          expires_at: "2026-12-06T18:00:00Z",
        }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ message: "unexpected" }), { status: 404 });
  };
  return impl as unknown as typeof fetch;
}
