import type { GitHubInstallationRecord, GitHubOAuthConnectionRecord } from "../../src/store.js";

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
    // ENC-1338: GET /app (app JWT) resolves the app slug for the
    // installation-flow connect URL.
    if (u.endsWith("/app")) return new Response(JSON.stringify({ slug: "enclave-test-app" }), { status: 200 });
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

/**
 * In-memory stand-in for the EventStore pick used by the GitHub OAuth
 * flow (src/github-oauth.ts Store). Signatures mirror src/store.ts
 * exactly; semantics mirror it too:
 *  - putGitHubOAuthState (store.ts:1000) prunes rows with
 *    expires_at <= nowIso before inserting.
 *  - consumeGitHubOAuthState (store.ts:1006) returns the tenant only
 *    when the row exists, is unconsumed, and expires_at > nowIso;
 *    unknown, consumed, and expired rows all return null without
 *    consuming. (The real store keys rows by sha256(nonce); the fake
 *    keys by the raw nonce, which is unobservable through this API.)
 *  - registerGitHubInstallation returns false on a tenant or
 *    installation unique conflict (store.ts:966).
 *  - put/get/setGitHubOAuthConnection upsert, read, and update the
 *    status row (store.ts:1014-1025).
 * Simplified: `registerResult`, when set, forces register's return
 * without recording (a test knob the real store has no equivalent
 * for); no other behaviour is simplified.
 */
export class FakeOAuthStore {
  states = new Map<string, { tenantId: string; expiresAt: string; consumed: boolean }>();
  installations = new Map<string, GitHubInstallationRecord>();
  connections = new Map<string, GitHubOAuthConnectionRecord>();
  registerResult: boolean | null = null;
  putGitHubOAuthState(nonce: string, tenantId: string, expiresAt: string, nowIso: string): void {
    for (const [key, row] of this.states) if (row.expiresAt <= nowIso) this.states.delete(key);
    this.states.set(nonce, { tenantId, expiresAt, consumed: false });
  }
  consumeGitHubOAuthState(nonce: string, nowIso: string): string | null {
    const row = this.states.get(nonce);
    if (!row || row.consumed || row.expiresAt <= nowIso) return null;
    row.consumed = true;
    return row.tenantId;
  }
  getGitHubInstallation(tenantId: string): GitHubInstallationRecord | null { return this.installations.get(tenantId) ?? null; }
  isGitHubInstallationTaken(installationId: string): boolean { return [...this.installations.values()].some((r) => r.installationId === installationId); }
  registerGitHubInstallation(tenantId: string, record: GitHubInstallationRecord): boolean {
    if (this.registerResult !== null) return this.registerResult;
    if (this.installations.has(tenantId) || this.isGitHubInstallationTaken(record.installationId)) return false;
    this.installations.set(tenantId, record);
    return true;
  }
  unregisterGitHubInstallation(tenantId: string): boolean { return this.installations.delete(tenantId); }
  putGitHubOAuthConnection(tenantId: string, installationId: string | null, login: string | null, status: "connected" | "disconnected", updatedAt: string): void {
    this.connections.set(tenantId, { installationId, login, status, updatedAt });
  }
  getGitHubOAuthConnection(tenantId: string): GitHubOAuthConnectionRecord | null { return this.connections.get(tenantId) ?? null; }
  setGitHubOAuthConnectionStatus(tenantId: string, status: "connected" | "disconnected", updatedAt: string): void {
    const row = this.connections.get(tenantId);
    if (row) this.connections.set(tenantId, { ...row, status, updatedAt });
  }
}
