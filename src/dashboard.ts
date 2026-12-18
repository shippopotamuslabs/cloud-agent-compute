// Dashboard v1 (Phase 2): a read-only web UI over the persisted event log,
// served by the daemon over HTTP on its own port (MCP stays on stdio).
//
// Hard rules (design doc §2 principle 1, §5, §8):
//  - Read-only, with exactly THREE permitted dashboard inputs, each of
//    which appends a single event and performs no action itself:
//    (1) the intent-note form (Phase 2): POST appends one
//        `intent.note_left` event to a session's log;
//    (2) environment Approve/Reject (Phase 3): POST appends one
//        `env.approved` / `env.rejected` event. Approval is the one human
//        gate in the system (the supply-chain gate, design §5 step 4) —
//        Tensor proposes a setup script, Sean gates it here, and even an
//        approval does nothing until Tensor explicitly calls env.publish.
//    (3) vault scoping (GitHub App auth plan, 2026-12-06; the owner's
//        commissioned addition): POST appends one `env.secret_bound` /
//        `env.secret_unbound` event binding a vault secret NAME to an
//        environment. Names and bindings only; values never pass through
//        this surface.
//    Session stop/archive and environment publish/archive are separate
//    management routes below. There is no dispatch, kill, steer, or any
//    other mutating control.
//  - The vault machine endpoints (POST /api/vault/exchange,
//    POST /api/vault/pull) form their own credential domain, checked
//    before the dashboard gate like the wake feed: a session presents
//    its own vault credential, and the dashboard password is never
//    accepted there (nor a vault credential here). The pull response is
//    the one place secret values leave the daemon; neither vault
//    request nor response is ever logged.
//  - Everything rendered here is folded from the same persisted event log
//    the hook reads (design §7). The dashboard never touches the
//    providers; its only broker contact is READING the DLQ for the
//    system section (Phase 4, design §7: dead letters are visible, never
//    silent).
//  - Phase 4 adds two MACHINE endpoints for the Muse hook (not UI
//    controls; nothing in the page calls them): GET /api/wake lists
//    undelivered wake records and POST /api/wake/<id>/delivered marks one
//    delivered after the hook has surfaced it.
//  - Live updates are server-sent events pushed at the moment an event is
//    PERSISTED (EventStore.onAppend), not polled from the raw queue.
//  - Auth: a static bearer password from CAC_DASHBOARD_PASSWORD (or deprecated
//    CAC_DASHBOARD_TOKEN), checked on every route. No password configured =>
//    the dashboard is not started at all (see index.ts). Browsers get the
//    password once via ?token=... which sets an HttpOnly cookie (EventSource
//    cannot set headers); API clients use the Authorization header.
//    Hash mode adds the login form plus cookie sessions. ENC-800 adds a
//    Firebase verifier: a JWT-shaped Bearer may verify as a tenant
//    principal, and POST /api/auth/firebase exchanges a verified token for
//    a tenant-bound cookie. Legacy credentials bind the owner break-glass
//    principal. Firebase tokens never unlock /api/wake, the vault
//    endpoints, or /mcp.
//
// Dependency-free: node:http + one inline HTML page (no frameworks).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  EnvDecisionConflictError,
  EnvDecisionValidationError,
  EnvManagementConflictError,
  EnvManagementValidationError,
  SessionManagementConflictError,
  type Daemon,
} from "./daemon.js";
import type { McpServer } from "./mcp.js";
import { handleMcpHttpRequest } from "./mcp-http.js";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";
import { verifyPassword } from "./password.js";
import { VaultAuthError, VaultValidationError } from "./vault.js";
import {
  FirebaseAuthError,
  looksLikeJwt,
  principalFromFirebaseClaims,
  type FirebaseIdTokenVerifierLike,
} from "./firebase-auth.js";
import { isTenantPrincipal, ownerBreakglassPrincipal, type Principal } from "./principal.js";
import { handleDashboardMcpTokens } from "./dashboard-mcp-tokens.js";
import { handleDashboardGitHub } from "./dashboard-github.js";
import {
  SESSION_STATUS_CATEGORIES,
  filterSessions,
  resolveDashboardRoute,
  sessionStatusCategory,
  sortSessions,
  type FilterableSession,
} from "./dashboard-format.js";
import { buildDashboardPage, buildLoginPage, getDashboardBundle } from "./dashboard-client.js";
import { curatedDisplayName, isCuratedEnvironmentSlug } from "./curated-envs.js";
import { RepoBindingValidationError } from "./repo-binding.js";
import type { EnvironmentState, SessionEvent, SessionState } from "./types.js";

export interface DashboardOptions {
  /** Legacy plaintext password (Bearer / ?token= / cookie). Ignored for browser auth when passwordHash is set. */
  token?: string;
  /**
   * scrypt hash of the dashboard password (CAC_DASHBOARD_PASSWORD_HASH,
   * minted by `cac passwd`). Enables the login form + server-side session
   * cookies; the password itself also works as a Bearer credential
   * (hash-verified) for scripts and the wake hook. The ?token= link flow
   * is disabled in this mode — it was the flaky path that kept locking
   * the owner out.
   */
  passwordHash?: string;
  /**
   * Dedicated machine credential for the wake feed ONLY (CAC_WAKE_TOKEN):
   * as a Bearer value it unlocks GET /api/wake and POST
   * /api/wake/:id/delivered and nothing else. It exists so the wake hook
   * never has to hold the owner's human password — password rotations
   * must not break wake delivery.
   */
  wakeToken?: string;
  port: number;
  host?: string;
  /**
   * MCP-over-HTTP mount on /mcp, gated by its OWN bearer credentials
   * (never the dashboard password): the legacy bearer (token) and
   * per-user MCP tokens (ENC-803). Per-user token resolution is
   * DB-backed on the daemon store, so the mount is enabled whenever
   * it is present.
   */
  mcp?: {
    server: McpServer;
    token?: string;
  };
  /** Broker label shown on the System page (e.g. "cloudflare-queues" or "local"). */
  brokerLabel?: string;
  /** Daemon version shown on the System page. */
  version?: string;
  /**
   * Firebase ID-token verifier (ENC-800). When set, a JWT-shaped Bearer
   * value is verified as a Firebase token first (see resolvePrincipal for
   * the deterministic order), and POST /api/auth/firebase exchanges a
   * verified token for a tenant-bound cookie session. Firebase tokens
   * stay off /api/wake, the vault endpoints, and /mcp.
   */
  firebaseVerifier?: FirebaseIdTokenVerifierLike;
}

interface DashboardSession {
  principal: Principal;
  expiresAt: number;
}

export interface RunningDashboard {
  server: Server;
  port: number;
  close(): Promise<void>;
  /**
   * Resolve the acting principal for a request: cookie session first,
   * then a JWT-shaped Firebase Bearer, then the legacy dashboard
   * credential. Null means unauthenticated. This is the same resolution
   * the HTTP gate uses; it exists as a seam so tests (and later
   * per-request tenant threading, ENC-801) can observe the binding.
   * Note the gate applies one extra rule on top: tenant principals are
   * refused on the wake routes.
   */
  resolvePrincipal(req: IncomingMessage, url?: URL | string): Promise<Principal | null>;
}

const COOKIE_NAME = "cac_token";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

function tokenMatches(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isDashboardHtmlPath(path: string): boolean {
  return resolveDashboardRoute(path) !== null;
}

function sessionSummary(s: SessionState, daemon: Daemon, principal: Principal): Record<string, unknown> {
  const doneTodos = s.todos.filter((t) => t.status === "done").length;
  return {
    session_id: s.session_id,
    kind: s.kind,
    status: s.status,
    live: daemon.isSessionLive(s.session_id, principal),
    archived: s.archived,
    archived_at: s.archived_at,
    environment: s.environment,
    project: s.project,
    provider: s.provider,
    // Title convention (ENC-1011): always present, null when unnamed,
    // matching the other nullable fields in this summary.
    title: s.title ?? null,
    created_at: s.created_at,
    last_activity_at: s.last_activity_at,
    event_count: s.event_count,
    waiting_question: s.waiting ? s.waiting.question : null,
    todo_progress: { done: doneTodos, total: s.todos.length },
    last_error: s.failure ? s.failure.error : null,
    completion_summary: s.completion ? s.completion.summary : null,
  };
}

/** Finished status categories eligible for the Archive finished action. */
function isFinishedStatus(status: unknown): boolean {
  return status === "done" || status === "failed" || status === "stopped";
}

/**
 * Strict integer query value for opt-in paging (ENC-1010): digits only
 * (an optional leading minus parses, then fails the range check), so
 * floats, blanks, and trailing junk answer the one plain 400 message.
 */
function parsePagingInt(raw: string, min: number, max: number): number | null {
  if (!/^-?\d+$/.test(raw)) return null;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function splitCsvParam(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function enrichEnvironment(
  env: EnvironmentState,
  sessions: readonly SessionState[],
  daemon: Daemon,
  principal: Principal,
): Record<string, unknown> {
  let sessionCount = 0;
  let liveSessionCount = 0;
  for (const s of sessions) {
    if (s.environment !== env.name) continue;
    sessionCount += 1;
    if (daemon.isSessionLive(s.session_id, principal)) liveSessionCount += 1;
  }
  const setupSessionLive = env.setup_session_id ? daemon.isSessionLive(env.setup_session_id, principal) : false;
  // ENC-1003: operator-owned curated environments carry curated:false in
  // the fold (only tenant-projected views set curated:true), so derive
  // curated_default from the ENC-806 slug allowlist for the Curated
  // defaults section. The curated flag itself stays untouched: vault
  // and archive gating key off it, and the operator keeps managing
  // their own curated environments.
  const curatedSlug = isCuratedEnvironmentSlug(env.name);
  return {
    ...env,
    session_count: sessionCount,
    live_session_count: liveSessionCount,
    setup_session_live: setupSessionLive,
    curated_default: Boolean(env.curated) || curatedSlug,
    display_name: env.display_name ?? (curatedSlug ? curatedDisplayName(env.name) ?? null : env.display_name),
  };
}

const MAX_SSE_CLIENTS = 32;

/** Strict canonical base64 decode for tenant vault bodies (ENC-807). */
function decodeStrictBase64(value: unknown): Buffer | null {
  if (typeof value !== "string" || value === "" || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const buf = Buffer.from(value, "base64");
  return buf.toString("base64") === value ? buf : null;
}

export async function startDashboard(daemon: Daemon, opts: DashboardOptions): Promise<RunningDashboard> {
  if (!opts.token && !opts.passwordHash) {
    throw new Error("dashboard requires a credential (legacy token or passwordHash)");
  }
  const throttle = new AuthThrottle();
  const hashMode = !!opts.passwordHash;
  /**
   * Cookie sessions: session id -> bound principal + expiry epoch ms.
   * In-memory: a daemon restart asks for one fresh login. Password-login
   * sessions bind the owner break-glass principal; Firebase exchange
   * sessions bind the tenant principal from the verified claims.
   */
  const loginSessions = new Map<string, DashboardSession>();

  const cookieValue = (req: IncomingMessage): string | null => {
    const cookie = req.headers.cookie;
    if (!cookie) return null;
    for (const part of cookie.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === COOKIE_NAME) {
        try {
          return decodeURIComponent(rest.join("="));
        } catch {
          return rest.join("=");
        }
      }
    }
    return null;
  };

  /**
   * Request principal resolution, in deterministic order:
   * 1. Cookie session (password login or Firebase exchange), when fresh.
   * 2. Bearer: when the value is JWT-shaped (three dotted parts) and a
   *    Firebase verifier is configured, Firebase verification is tried
   *    first; success yields a tenant principal built only from verified
   *    claims. A JWT-shaped value that fails verification falls through
   *    to the legacy credential check, so the legacy password-as-bearer
   *    keeps working exactly as before. A non-JWT Bearer never reaches
   *    the verifier.
   * 3. Legacy credential: hash mode verifies the password bearer; legacy
   *    mode matches the plaintext token from Bearer, ?token=, or the
   *    token cookie. Any legacy success is break-glass.
   */
  const resolvePrincipal = async (
    req: IncomingMessage,
    url: URL,
  ): Promise<Principal | null> => {
    const sid = cookieValue(req);
    if (sid) {
      const session = loginSessions.get(sid);
      if (session && session.expiresAt > Date.now()) return session.principal;
      if (session) loginSessions.delete(sid);
    }

    const auth = req.headers.authorization;
    if (auth?.startsWith("Bearer ")) {
      const bearer = auth.slice("Bearer ".length);
      if (opts.firebaseVerifier && looksLikeJwt(bearer)) {
        try {
          const claims = await opts.firebaseVerifier.verify(bearer);
          // Tenant principal: constructed only from verified Firebase claims.
          return principalFromFirebaseClaims(claims);
        } catch {
          // Fall through to the legacy credential check (step 3). The
          // rejection reason is never logged with token material.
        }
      }
      if (hashMode) {
        if (await verifyPassword(bearer, opts.passwordHash!)) {
          // Break-glass: dashboard password bearer success.
          return ownerBreakglassPrincipal(daemon.tenantId);
        }
        return null;
      }
      if (tokenMatches(bearer, opts.token!)) {
        // Break-glass: dashboard legacy token bearer success.
        return ownerBreakglassPrincipal(daemon.tenantId);
      }
      return null;
    }

    if (!hashMode) {
      const query = url.searchParams.get("token");
      if (query && tokenMatches(query, opts.token!)) {
        // Break-glass: dashboard legacy token (?token=) success.
        return ownerBreakglassPrincipal(daemon.tenantId);
      }
      const cookie = cookieValue(req);
      if (cookie && tokenMatches(cookie, opts.token!)) {
        // Break-glass: dashboard legacy token (cookie) success.
        return ownerBreakglassPrincipal(daemon.tenantId);
      }
    }
    return null;
  };

  const checkAuth = async (req: IncomingMessage, url: URL): Promise<boolean> => {
    return (await resolvePrincipal(req, url)) !== null;
  };

  // SSE clients register with their principal's tenant; an event is
    // written only to clients of the tenant it was persisted under.
    const sseClients = new Set<{ res: ServerResponse; tenantId: string }>();
    const unsubscribe = daemon.store.onAppend((ev: SessionEvent) => {
      const line = `data: ${JSON.stringify({
        session_id: ev.session_id,
        seq: ev.seq,
        type: ev.type,
        ts: ev.ts,
      })}\n\n`;
      for (const client of sseClients) {
        if (client.tenantId !== ev.tenant_id) continue;
        try {
          client.res.write(line);
        } catch {
          sseClients.delete(client);
        }
      }
    });
  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(": heartbeat\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25_000);
  heartbeat.unref();

  const sendJson = (res: ServerResponse, status: number, value: unknown): void => {
    const body = JSON.stringify(value);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  };

  const readRequestBody = async (
    req: IncomingMessage,
    res: ServerResponse,
    tooLargeMsg: string,
    maxBytes = 16_384,
  ): Promise<string | null> => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > maxBytes) {
        sendJson(res, 413, { error: tooLargeMsg });
        return null;
      }
    }
    return body;
  };

  const parseOptionalJsonObject = (
    body: string,
    res: ServerResponse,
  ): Record<string, unknown> | null => {
    if (body.trim().length === 0) return {};
    try {
      const raw = JSON.parse(body);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        sendJson(res, 400, { error: "body must be a JSON object" });
        return null;
      }
      return raw as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: "body must be valid JSON" });
      return null;
    }
  };

  const parseJsonObject = (
    body: string,
    res: ServerResponse,
    errorMessage: string,
  ): Record<string, unknown> | null => {
    try {
      const raw = JSON.parse(body) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        sendJson(res, 400, { error: errorMessage });
        return null;
      }
      return raw as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: errorMessage });
      return null;
    }
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const path = url.pathname;

      // ---- MCP transport: its own credential domain, checked before the
      // dashboard gate. The dashboard password must not drive, and the MCP
      // credential must not unlock the dashboard. ----
      if (path === "/mcp") {
        if (!opts.mcp) {
          sendJson(res, 404, { error: "not found" });
          return;
        }
        // Per-user token resolution is DB-backed on the daemon store, so a
        // mounted MCP surface always resolves per-user tokens. The disabled
        // case is a missing mount.
        await handleMcpHttpRequest(opts.mcp.server, opts.mcp.token ?? null, req, res, throttle, {
          resolveTokenPrincipal: (presented) => daemon.resolveMcpTokenPrincipal(presented),
        });
        return;
      }

      // ---- login / logout (hash mode): the only unauthenticated routes ----
      if (hashMode && path === "/login" && req.method === "GET") {
        if (await checkAuth(req, url)) {
          res.writeHead(302, { location: "/" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(buildLoginPage());
        return;
      }
      if (hashMode && path === "/login" && req.method === "POST") {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 16_384) {
            sendJson(res, 413, { error: "login body too large" });
            return;
          }
        }
        let password = "";
        try {
          if ((req.headers["content-type"] ?? "").includes("application/json")) {
            password = String((JSON.parse(body) as { password?: unknown }).password ?? "");
          } else {
            password = new URLSearchParams(body).get("password") ?? "";
          }
        } catch {
          password = "";
        }
        if (password && (await verifyPassword(password, opts.passwordHash!))) {
          throttle.recordSuccess(clientKey(req, "login"));
          const sid = randomBytes(32).toString("hex");
          // Break-glass: password-login session binds the owner principal.
          loginSessions.set(sid, {
            principal: ownerBreakglassPrincipal(daemon.tenantId),
            expiresAt: Date.now() + SESSION_TTL_MS,
          });
          res.writeHead(302, {
            "set-cookie": `${COOKIE_NAME}=${sid}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`,
            location: "/",
          });
          res.end();
          return;
        }
        await sleep(throttle.recordFailure(clientKey(req, "login")));
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(buildLoginPage("Wrong password. Try again."));
        return;
      }
      if (hashMode && path === "/logout" && req.method === "POST") {
        const sid = cookieValue(req);
        if (sid) loginSessions.delete(sid);
        res.writeHead(302, {
          "set-cookie": `${COOKIE_NAME}=; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=0`,
          location: "/login",
        });
        res.end();
        return;
      }

      // ---- Firebase exchange (ENC-800): verified ID token -> tenant-bound
      // cookie session. Unauthenticated like the login form; throttled like
      // other auth failures. This route exists only when a verifier is
      // configured. Failures carry the verifier reason only, never token
      // material. Data routes below run under the resolved principal's
      // tenant (ENC-801 per-request threading). ----
      if (opts.firebaseVerifier && path === "/api/auth/firebase" && req.method === "POST") {
        const body = await readRequestBody(req, res, "firebase auth body too large");
        if (body === null) return;
        const parsed = parseJsonObject(body, res, "body must be JSON: {\"idToken\": \"...\"}");
        if (!parsed) return;
        const idToken = parsed.idToken;
        if (typeof idToken !== "string" || idToken === "") {
          sendJson(res, 400, { error: "body must be JSON: {\"idToken\": \"...\"}" });
          return;
        }
        try {
          const claims = await opts.firebaseVerifier.verify(idToken);
          // Tenant principal: constructed only from verified Firebase claims.
          const principal = principalFromFirebaseClaims(claims);
          throttle.recordSuccess(clientKey(req, "firebase-auth"));
          const sid = randomBytes(32).toString("hex");
          loginSessions.set(sid, { principal, expiresAt: Date.now() + SESSION_TTL_MS });
          res.writeHead(200, {
            "content-type": "application/json",
            "cache-control": "no-store",
            "set-cookie": `${COOKIE_NAME}=${sid}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`,
          });
          res.end(JSON.stringify({ tenantId: principal.tenantId }));
          return;
        } catch (err) {
          await sleep(throttle.recordFailure(clientKey(req, "firebase-auth")));
          const reason = err instanceof FirebaseAuthError ? err.reason : "jwks-unavailable";
          sendJson(res, 401, { error: `unauthorized: firebase token rejected (${reason})` });
          return;
        }
      }

      // ---- wake feed: its own scoped machine credential ----
      // The wake token is Bearer-only (never a cookie or a query param)
      // and opens exactly the two hook routes; everything else still
      // requires full dashboard auth.
      const isWakeRoute = path === "/api/wake" || /^\/api\/wake\/\d+\/delivered$/.test(path);
      const authz = req.headers.authorization;
      const bearer = authz?.startsWith("Bearer ") ? authz.slice("Bearer ".length) : null;
      const wakeAuthed = isWakeRoute && !!opts.wakeToken && tokenMatches(bearer, opts.wakeToken);

      // ---- vault: the session credential domain ----
      // Checked before the dashboard gate, like the wake feed. Exchange
      // takes the one-time bootstrap token in the JSON body; pull takes
      // the session credential as a Bearer value. Nothing in this block
      // logs: requests carry tokens and responses carry secret values.
      const isVaultRoute = path === "/api/vault/exchange" || path === "/api/vault/pull";
      if (isVaultRoute) {
        if (req.method !== "POST") {
          sendJson(res, 405, { error: "method not allowed: vault endpoints accept POST" });
          return;
        }
        const body = await readRequestBody(req, res, "vault body too large");
        if (body === null) return;
        try {
          if (path === "/api/vault/exchange") {
            const parsed = parseJsonObject(
              body,
              res,
              "body must be JSON: {\"session_id\": \"...\", \"bootstrap_token\": \"...\"}",
            );
            if (!parsed) return;
            const out = await daemon.exchangeVaultBootstrapByToken(
              typeof parsed.session_id === "string" ? parsed.session_id : "",
              typeof parsed.bootstrap_token === "string" ? parsed.bootstrap_token : "",
            );
            throttle.recordSuccess(clientKey(req, "vault"));
            sendJson(res, 200, out);
            return;
          }
          const out = await daemon.pullVaultSecretsByCredential(bearer ?? "");
          throttle.recordSuccess(clientKey(req, "vault"));
          sendJson(res, 200, out);
          return;
        } catch (err) {
          await sleep(throttle.recordFailure(clientKey(req, "vault")));
          if (err instanceof VaultAuthError) {
            sendJson(res, 401, { error: err.message });
            return;
          }
          if (err instanceof VaultValidationError) {
            sendJson(res, 400, { error: err.message });
            return;
          }
          sendJson(res, 500, { error: "vault request failed" });
          return;
        }
      }

      // ---- auth: every other route, no exceptions ----
      // The wake routes keep their own credential domain: a tenant
      // principal (Firebase Bearer or Firebase cookie session) never
      // passes here. The wake token itself, and legacy dashboard
      // credentials (break-glass principals), keep today's behavior.
      const requestPrincipal = wakeAuthed ? null : await resolvePrincipal(req, url);
      const tenantOnWakeRoute =
        isWakeRoute && requestPrincipal?.kind === "tenant";
      if (!wakeAuthed && (tenantOnWakeRoute || requestPrincipal === null)) {
        // Diagnostic (kept deliberately): never log credential values, only
        // the shape of what was PRESENTED — which channels carried something
        // and how long it was. The expected credential's shape is never
        // logged: a fingerprint of it would be an offline brute-force
        // oracle for a weak hand-set password (audit F5, 2026-12-05).
        const q = url.searchParams.get("token");
        const cookieNames = (req.headers.cookie ?? "")
          .split(";")
          .map((p) => p.trim().split("=")[0])
          .filter(Boolean);
        const fp = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
        process.stderr.write(
          `[cac] dashboard 401: path=${path} query_token=${q ? `len${q.length} fp${fp(q)}` : "absent"} ` +
            `bearer=${req.headers.authorization ? "present" : "absent"} cookies=[${cookieNames.join(",")}]\n`,
        );
        await sleep(throttle.recordFailure(clientKey(req, "dashboard")));
        // Browsers get sent to the login form; API clients get the 401.
        if (hashMode && req.method === "GET" && isDashboardHtmlPath(path)) {
          res.writeHead(302, { location: "/login" });
          res.end();
          return;
        }
        sendJson(res, 401, { error: "unauthorized: dashboard auth required" });
        return;
      }
      throttle.recordSuccess(clientKey(req, "dashboard"));
      // Acting principal for every data route below. The wake token is a
      // legacy operator credential, so wake-authed requests act as the
      // owner break-glass principal (break-glass construction site).
      const principal: Principal = wakeAuthed
        ? ownerBreakglassPrincipal(daemon.tenantId)
        : requestPrincipal!;
      // Legacy mode only: a valid ?token= becomes an HttpOnly cookie and
      // the URL is cleaned, so the token does not linger in the address bar.
      if (!hashMode && url.searchParams.has("token") && isDashboardHtmlPath(path)) {
        res.writeHead(302, {
          "set-cookie": `${COOKIE_NAME}=${encodeURIComponent(opts.token!)}; HttpOnly; Secure; Path=/; SameSite=Strict`,
          location: path,
        });
        res.end();
        return;
      }

      try {
        // ---- HTML shell (sessions, detail, environments, system share one shell; React routes by path) ----
        // The Admin shell is operator-only (ENC-1005): a tenant principal
        // receives the same 404 answer an unknown HTML path receives, so
        // the surface reads as absent. The daemon gate here is the security
        // boundary; the React route guard is only a courtesy.
        if (req.method === "GET" && path === "/admin" && isTenantPrincipal(principal)) {
          sendJson(res, 404, { error: "not found" });
          return;
        }
        if (req.method === "GET" && resolveDashboardRoute(path) !== null) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(buildDashboardPage({ hashMode }));
          return;
        }
        if (path === "/assets/dashboard.js") {
          if (req.method !== "GET") {
            sendJson(res, 405, { error: "method not allowed" });
            return;
          }
          const bundle = getDashboardBundle();
          res.writeHead(200, {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(bundle.code);
          return;
        }

        // ---- JSON API (folds of the persisted log) ----
        if (req.method === "GET" && path === "/api/vault/secrets") {
          // Vault secret names (names only). Operator principals read
          // the env-sourced catalog; tenant principals read their own
          // Secret Manager names (ENC-807, additive v1).
          try {
            sendJson(res, 200, { names: await daemon.listVaultSecretNamesFor(principal) });
          } catch {
            sendJson(res, 500, { error: "secret store unavailable" });
          }
          return;
        }
        // ---- tenant vault ciphertext + unlock (ENC-807 decision,
        // Dec 16 2026): the dashboard manages names and bindings only;
        // ciphertext moves as opaque bytes and the DEK stays in daemon
        // memory. Tenant principals only. Nothing from these bodies is
        // ever logged.
        const vaultCiphertext = path.match(/^\/api\/vault\/secrets\/([^/]+)\/ciphertext$/);
        if (req.method === "POST" && vaultCiphertext) {
          if (!isTenantPrincipal(principal)) {
            sendJson(res, 400, { error: "vault ciphertext upload is tenant-only" });
            return;
          }
          const name = decodeURIComponent(vaultCiphertext[1]);
          const body = await readRequestBody(req, res, "vault ciphertext body too large", 32_768);
          if (body === null) return;
          const parsed = parseJsonObject(body, res, "body must be JSON: {\"ciphertext_b64\": \"...\", \"alias\": \"...\"}");
          if (!parsed) return;
          const bytes = decodeStrictBase64(parsed.ciphertext_b64);
          if (!bytes) {
            await sleep(throttle.recordFailure(clientKey(req, "vault-tenant")));
            sendJson(res, 400, { error: "ciphertext_b64 must be base64" });
            return;
          }
          if (parsed.alias !== undefined && typeof parsed.alias !== "string") {
            await sleep(throttle.recordFailure(clientKey(req, "vault-tenant")));
            sendJson(res, 400, { error: "alias must be a string" });
            return;
          }
          try {
            await daemon.putTenantSecretCiphertext(
              principal,
              name,
              typeof parsed.alias === "string" ? parsed.alias : undefined,
              bytes,
            );
            throttle.recordSuccess(clientKey(req, "vault-tenant"));
            sendJson(res, 201, { ok: true });
          } catch (err) {
            if (err instanceof VaultValidationError) {
              await sleep(throttle.recordFailure(clientKey(req, "vault-tenant")));
              sendJson(res, 400, { error: err.message });
              return;
            }
            sendJson(res, 500, { error: "secret store unavailable" });
          }
          return;
        }
        if (req.method === "POST" && path === "/api/vault/unlock") {
          if (!isTenantPrincipal(principal)) {
            sendJson(res, 400, { error: "vault unlock is tenant-only" });
            return;
          }
          const body = await readRequestBody(req, res, "vault unlock body too large");
          if (body === null) return;
          const parsed = parseJsonObject(body, res, "body must be JSON: {\"dek_b64\": \"...\"}");
          if (!parsed) return;
          const dek = decodeStrictBase64(parsed.dek_b64);
          if (!dek) {
            await sleep(throttle.recordFailure(clientKey(req, "vault-tenant")));
            sendJson(res, 400, { error: "dek_b64 must be base64" });
            return;
          }
          try {
            const out = daemon.putVaultDek(principal, dek);
            throttle.recordSuccess(clientKey(req, "vault-tenant"));
            sendJson(res, 200, { ok: true, expires_at: new Date(out.expiresAt).toISOString() });
          } catch (err) {
            if (err instanceof VaultValidationError) {
              await sleep(throttle.recordFailure(clientKey(req, "vault-tenant")));
              sendJson(res, 400, { error: err.message });
              return;
            }
            sendJson(res, 500, { error: "vault unlock failed" });
          } finally {
            dek.fill(0);
          }
          return;
        }
        // ---- account surface (ENC-804): acting identity + entitlement verdict ----
        if (req.method === "GET" && path === "/api/account") {
          sendJson(res, 200, await daemon.getAccount(principal));
          return;
        }
        // ---- usage (ENC-810): metering totals for the caller's tenant only.
        // The tenant comes from the principal; any tenantId query param is
        // ignored. Period params: from/to ISO timestamps, [from, to). ----
        if (req.method === "GET" && path === "/api/usage") {
          try {
            sendJson(
              res,
              200,
              daemon.getUsage(principal, {
                from: url.searchParams.get("from") ?? undefined,
                to: url.searchParams.get("to") ?? undefined,
              }),
            );
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        if (req.method === "GET" && path === "/api/sessions") {
          // ENC-1010 opt-in paging: no recognized paging/filter param
          // answers the legacy bare array in creation order, unchanged
          // for the hook, sidebar tree, QuickJump, and external clients.
          // Any recognized param (limit, offset, status, environment,
          // kind, archived, q, sort) switches to the paged envelope.
          const pagedParams = ["limit", "offset", "status", "environment", "kind", "archived", "q", "sort"];
          const paged = pagedParams.some((name) => url.searchParams.has(name));
          const summaries = daemon
            .listSessionStates(principal)
            .map((s) => sessionSummary(s, daemon, principal)) as unknown as FilterableSession[];
          if (!paged) {
            sendJson(res, 200, summaries);
            return;
          }
          const limitRaw = url.searchParams.get("limit");
          const limit = limitRaw === null ? 50 : parsePagingInt(limitRaw, 1, 200);
          if (limit === null) {
            sendJson(res, 400, { error: "limit must be an integer between 1 and 200" });
            return;
          }
          const offsetRaw = url.searchParams.get("offset");
          const offset = offsetRaw === null ? 0 : parsePagingInt(offsetRaw, 0, Number.MAX_SAFE_INTEGER);
          if (offset === null) {
            sendJson(res, 400, { error: "offset must be a non-negative integer" });
            return;
          }
          const statusRaw = url.searchParams.get("status");
          const categoryIds = new Set<string>(SESSION_STATUS_CATEGORIES.map((c) => c.id));
          let categories: string[];
          if (statusRaw === null) {
            categories = [...categoryIds];
          } else if (statusRaw === "") {
            categories = [];
          } else {
            categories = splitCsvParam(statusRaw);
            const unknown = categories.find((id) => !categoryIds.has(id));
            if (unknown !== undefined) {
              sendJson(res, 400, { error: `unknown status category ${unknown}` });
              return;
            }
          }
          const kindRaw = url.searchParams.get("kind");
          const kind = kindRaw === null ? "all" : kindRaw;
          if (kind !== "run" && kind !== "setup" && kind !== "all") {
            sendJson(res, 400, { error: "kind must be run, setup, or all" });
            return;
          }
          const archivedRaw = url.searchParams.get("archived");
          const archived = archivedRaw === null ? "exclude" : archivedRaw;
          if (archived !== "include" && archived !== "exclude") {
            sendJson(res, 400, { error: "archived must be include or exclude" });
            return;
          }
          const sortRaw = url.searchParams.get("sort");
          const sort = sortRaw === null ? "activity-desc" : sortRaw;
          if (sort !== "activity-desc" && sort !== "activity-asc" && sort !== "project-asc" && sort !== "project-desc") {
            sendJson(res, 400, { error: "sort must be activity-desc, activity-asc, project-asc, or project-desc" });
            return;
          }
          const environmentRaw = url.searchParams.get("environment");
          const environments = environmentRaw === null ? undefined : splitCsvParam(environmentRaw);
          // Unfiltered totals and facets ride every page (ENC-1010):
          // session_total counts all sessions, running_total counts the
          // raw running status, and archivable_total counts sessions
          // the Archive finished action may archive (not archived, no
          // live handle, finished status). Status facets exclude
          // archived sessions (their count rides in facets.archived),
          // matching the dashboard funnel menu; environment facets
          // count every session, archived included, as the funnel
          // counts did over the full loaded list.
          const statusFacets: Record<string, number> = {};
          for (const c of SESSION_STATUS_CATEGORIES) statusFacets[c.id] = 0;
          const environmentFacets: Record<string, number> = {};
          let archivedFacet = 0;
          let runningTotal = 0;
          let archivableTotal = 0;
          for (const summary of summaries) {
            if (summary.status === "running") runningTotal += 1;
            if (summary.archived) {
              archivedFacet += 1;
            } else {
              const category = sessionStatusCategory(summary.status);
              statusFacets[category] = (statusFacets[category] || 0) + 1;
            }
            if (typeof summary.environment === "string" && summary.environment) {
              environmentFacets[summary.environment] = (environmentFacets[summary.environment] || 0) + 1;
            }
            if (!summary.archived && !summary.live && isFinishedStatus(summary.status)) {
              archivableTotal += 1;
            }
          }
          const filtered = filterSessions(summaries, {
            query: url.searchParams.get("q") ?? undefined,
            categories,
            includeArchived: archived === "include",
            environments,
            kind,
          });
          const dashIdx = sort.lastIndexOf("-");
          const sorted = sortSessions(filtered, sort.slice(0, dashIdx), {
            direction: sort.endsWith("-asc") ? "asc" : "desc",
          });
          sendJson(res, 200, {
            sessions: sorted.slice(offset, offset + limit),
            total: sorted.length,
            limit,
            offset,
            session_total: summaries.length,
            running_total: runningTotal,
            archivable_total: archivableTotal,
            facets: {
              status: statusFacets,
              environments: environmentFacets,
              archived: archivedFacet,
            },
          });
          return;
        }
        if (req.method === "GET" && path === "/api/environments") {
          const sessions = daemon.listSessionStates(principal);
          sendJson(
            res,
            200,
            daemon.listEnvironmentStates(principal).map((e) => enrichEnvironment(e, sessions, daemon, principal)),
          );
          return;
        }
        const apiEnv = path.match(/^\/api\/environments\/([^/]+)$/);
        if (req.method === "GET" && apiEnv) {
          const state = daemon.getEnvironmentState(decodeURIComponent(apiEnv[1]), principal);
          if (!state) {
            sendJson(res, 404, { error: "unknown environment" });
            return;
          }
          sendJson(res, 200, enrichEnvironment(state, daemon.listSessionStates(principal), daemon, principal));
          return;
        }
        const apiSessionEvents = path.match(/^\/api\/sessions\/([^/]+)\/events$/);
        if (req.method === "GET" && apiSessionEvents) {
          const sessionId = decodeURIComponent(apiSessionEvents[1]);
          const events = daemon.getSessionEvents(sessionId, principal);
          if (!events) {
            sendJson(res, 404, { error: "unknown session" });
            return;
          }
          sendJson(res, 200, {
            session_id: sessionId,
            events: events.map((e) => ({ seq: e.seq, type: e.type, ts: e.ts, payload: e.payload })),
          });
          return;
        }
        const apiSession = path.match(/^\/api\/sessions\/([^/]+)$/);
        if (req.method === "GET" && apiSession) {
          const sessionId = decodeURIComponent(apiSession[1]);
          const state = daemon.getState(sessionId, principal);
          if (!state) {
            sendJson(res, 404, { error: "unknown session" });
            return;
          }
          sendJson(res, 200, { ...state, live: daemon.isSessionLive(sessionId, principal) });
          return;
        }

        // ---- live updates: SSE over newly persisted events ----
        if (req.method === "GET" && path === "/api/events") {
          if (sseClients.size >= MAX_SSE_CLIENTS) {
            sendJson(res, 503, { error: "too many event streams" });
            return;
          }
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
          });
          res.write(": connected\n\n");
          const client = { res, tenantId: principal.tenantId };
          sseClients.add(client);
          req.on("close", () => sseClients.delete(client));
          return;
        }

        // ---- Phase 4: system section data (broker DLQ, providers, wakes) ----
        // Operator-only (ENC-804): the payload mixes principal-scoped counts
        // with global operator data (uptime, broker, live-stream count,
        // providers). Tenant principals receive the same 404 answer as an
        // unknown route, so the surface reads as absent.
        if (req.method === "GET" && path === "/api/system" && isTenantPrincipal(principal)) {
          sendJson(res, 404, { error: "not found" });
          return;
        }
        if (req.method === "GET" && path === "/api/system") {
          const dlq = await daemon.listDlq(principal);
          const sessions = daemon.listSessionStates(principal);
          const envs = daemon.listEnvironmentStates(principal);
          const wakes = daemon.listAllWakeRecords(principal);
          const pendingWakes = wakes.filter((w) => !w.delivered).length;
          const recentWakes = wakes.slice(-25).reverse();
          const spritesQuota = await daemon.listSpriteQuota();
          sendJson(res, 200, {
            dlq_count: dlq.length,
            dlq,
            version: opts.version ?? "0.0.0",
            tenant_id: principal.tenantId,
            started_at: daemon.startedAt,
            uptime_ms: Math.max(0, Date.now() - Date.parse(daemon.startedAt)),
            broker: opts.brokerLabel ?? "local",
            sse_clients: sseClients.size,
            providers: daemon.providerStatus(),
            sprites_quota: spritesQuota,
            webhook: { configured: daemon.isWakeWebhookConfigured() },
            storage: {
              ...daemon.getStorageStats(principal),
              tenant_event_budget_bytes: daemon.getTenantEventBudgetBytes(),
            },
            counts: {
              sessions_total: sessions.length,
              sessions_live: daemon.liveSessionCount(principal),
              sessions_waiting: sessions.filter((s) => !s.archived && s.status === "waiting").length,
              sessions_archived: sessions.filter((s) => s.archived).length,
              environments_total: envs.length,
              environments_pending_approval: envs.filter((e) => !e.archived && e.status === "pending_approval").length,
              environments_publishing: envs.filter((e) => e.status === "publishing").length,
              environments_archived: envs.filter((e) => e.archived).length,
            },
            wakes: {
              pending: pendingWakes,
              total: wakes.length,
              recent: recentWakes,
            },
          });
          return;
        }

        // ---- Admin section (ENC-1005): operator-only, like /api/system.
        // Tenant principals fall through to the final 404 handler below, so
        // every admin API path reads as absent (GET: 404 not found, the same
        // bytes an unknown API route receives; POST budget: 405, the same
        // answer an unknown POST API path receives). ----
        if (req.method === "GET" && path === "/api/admin/tenants" && !isTenantPrincipal(principal)) {
          sendJson(res, 200, daemon.getAdminTenantRollups());
          return;
        }
        if (req.method === "GET" && path === "/api/admin/rate-card" && !isTenantPrincipal(principal)) {
          sendJson(res, 200, daemon.getAdminRateCard());
          return;
        }
        if (req.method === "GET" && path === "/api/admin/vault-status" && !isTenantPrincipal(principal)) {
          sendJson(res, 200, daemon.getVaultStatus());
          return;
        }
        if (req.method === "GET" && path === "/api/admin/reconciler" && !isTenantPrincipal(principal)) {
          sendJson(res, 200, daemon.getReconcilerStatus());
          return;
        }
        if (req.method === "POST" && path === "/api/admin/budget" && !isTenantPrincipal(principal)) {
          const body = await readRequestBody(req, res, "admin budget body too large");
          if (body === null) return;
          const parsed = parseJsonObject(body, res, 'body must be JSON: {"bytes": 12345}');
          if (!parsed) return;
          if (!("bytes" in parsed) || (parsed.bytes !== null && (typeof parsed.bytes !== "number" || !Number.isInteger(parsed.bytes) || parsed.bytes < 1))) {
            sendJson(res, 400, { error: "bytes must be a positive integer or null" });
            return;
          }
          try {
            const budgetBytes = daemon.setTenantEventBudgetBytes(parsed.bytes as number | null);
            sendJson(res, 200, { ok: true, budget_bytes: budgetBytes });
          } catch (err) {
            // Validation already returned 400 above; a throw here is the
            // durable audit append failing, in which case the budget was
            // not applied (audit-first ordering in the daemon setter).
            sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        // ---- Phase 4: hook feed (machine endpoints, not UI controls) ----
        if (req.method === "GET" && path === "/api/wake") {
          // ENC-1010 opt-in paging: no paging param answers the legacy
          // pending bare array (oldest first) the hook CLI consumes.
          // scope, limit, or offset switches to the paged envelope;
          // limit without scope defaults to the pending scope.
          const paged = ["scope", "limit", "offset"].some((name) => url.searchParams.has(name));
          if (!paged) {
            sendJson(res, 200, daemon.listPendingWakes(principal));
            return;
          }
          const scopeRaw = url.searchParams.get("scope");
          const scope = scopeRaw === null ? "pending" : scopeRaw;
          if (scope !== "pending" && scope !== "delivered" && scope !== "all") {
            sendJson(res, 400, { error: "scope must be pending, delivered, or all" });
            return;
          }
          const limitRaw = url.searchParams.get("limit");
          const limit = limitRaw === null ? 50 : parsePagingInt(limitRaw, 1, 200);
          if (limit === null) {
            sendJson(res, 400, { error: "limit must be an integer between 1 and 200" });
            return;
          }
          const offsetRaw = url.searchParams.get("offset");
          const offset = offsetRaw === null ? 0 : parsePagingInt(offsetRaw, 0, Number.MAX_SAFE_INTEGER);
          if (offset === null) {
            sendJson(res, 400, { error: "offset must be a non-negative integer" });
            return;
          }
          sendJson(res, 200, daemon.listWakeRecordsPaged(principal, { scope, limit, offset }));
          return;
        }
        const wakeDelivered = path.match(/^\/api\/wake\/(\d+)\/delivered$/);
        if (req.method === "POST" && wakeDelivered) {
          const id = Number.parseInt(wakeDelivered[1], 10);
          if (!daemon.markWakeDelivered(id, principal)) {
            sendJson(res, 404, { error: `no undelivered wake record ${id}` });
            return;
          }
          sendJson(res, 200, { ok: true, id });
          return;
        }

        // ---- environment creation (ENC-1013): starts a setup session
        // for a named environment, optionally binding one GitHub repo.
        // Body {"environment": "name", "provider"?: "...", "repo"?:
        // "owner/name"}. Repo validation (slug shape, connected GitHub,
        // accessibility) runs in the daemon before any VM spend and
        // answers plain 400s; the clone itself runs in the setup
        // session workdir. 201 with the setup session identity.
        if (req.method === "POST" && path === "/api/environments") {
          const body = await readRequestBody(req, res, "environment create body too large");
          if (body === null) return;
          const parsed = parseJsonObject(body, res, 'body must be JSON: {"environment": "..."}');
          if (!parsed) return;
          const envName = typeof parsed.environment === "string" ? parsed.environment : typeof parsed.name === "string" ? parsed.name : "";
          if (!envName) {
            sendJson(res, 400, { error: "environment name is required" });
            return;
          }
          try {
            const result = await daemon.startSetupSession({
              environment: envName,
              provider: typeof parsed.provider === "string" ? parsed.provider : undefined,
              repo: parsed.repo,
              principal,
            });
            sendJson(res, 201, { ok: true, ...result });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof RepoBindingValidationError || err instanceof VaultValidationError ? 400
              : msg.startsWith("unknown environment") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        // ---- the ONE permitted input: append an intent note ----
        const notePost = path.match(/^\/api\/sessions\/([^/]+)\/notes$/);
        if (req.method === "POST" && notePost) {
          const sessionId = decodeURIComponent(notePost[1]);
          const body = await readRequestBody(req, res, "note body too large");
          if (body === null) return;
          let text: unknown;
          try {
            text = (JSON.parse(body) as { text?: unknown }).text;
          } catch {
            sendJson(res, 400, { error: "body must be JSON: {\"text\": \"...\"}" });
            return;
          }
          if (typeof text !== "string" || !text.trim()) {
            sendJson(res, 400, { error: "note text is required" });
            return;
          }
          try {
            const ev = await daemon.addIntentNote(sessionId, text, principal);
            sendJson(res, 201, { ok: true, seq: ev.seq, type: ev.type });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            sendJson(res, msg.startsWith("unknown session") ? 404 : 400, { error: msg });
          }
          return;
        }

        // ---- session management: stop, reap, archive, unarchive ----
        // ENC-1010 bulk archive: exact literal checked before the
        // :id-shaped patterns below so "archive-finished" can never be
        // read as a session id.
        if (req.method === "POST" && path === "/api/sessions/archive-finished") {
          try {
            const archived = await daemon.archiveFinishedSessions(principal);
            sendJson(res, 201, { ok: true, archived });
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }
        const sessionReap = path.match(/^\/api\/sessions\/([^/]+)\/reap$/);
        if (req.method === "POST" && sessionReap) {
          const sessionId = decodeURIComponent(sessionReap[1]);
          try {
            const result = await daemon.reapSessionFromDashboard(sessionId, principal);
            sendJson(res, 200, { ok: true, session_id: sessionId, ...result });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof SessionManagementConflictError ? 409
              : msg.startsWith("unknown session") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }
        const sessionStop = path.match(/^\/api\/sessions\/([^/]+)\/stop$/);
        if (req.method === "POST" && sessionStop) {
          const sessionId = decodeURIComponent(sessionStop[1]);
          try {
            const result = await daemon.stopSessionFromDashboard(sessionId, principal);
            sendJson(res, 200, { ok: true, session_id: sessionId, ...result });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof SessionManagementConflictError ? 409
              : msg.startsWith("unknown session") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }
        const sessionArchive = path.match(/^\/api\/sessions\/([^/]+)\/(archive|unarchive)$/);
        if (req.method === "POST" && sessionArchive) {
          const sessionId = decodeURIComponent(sessionArchive[1]);
          const archived = sessionArchive[2] === "archive";
          try {
            const ev = await daemon.setSessionArchived(sessionId, archived, principal);
            sendJson(res, 201, { ok: true, session_id: sessionId, archived, seq: ev.seq, type: ev.type });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof SessionManagementConflictError ? 409
              : msg.startsWith("unknown session") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        // ---- permitted input #2: environment approval decision ----
        // Appends exactly one env.approved / env.rejected event (via the
        // daemon, verified persisted) and performs no other action.
        // Approval binds to the exact script_revision + script_sha256
        // displayed in the dashboard and rejects stale approvals with 409.
        const envDecision = path.match(/^\/api\/environments\/([^/]+)\/(approve|reject)$/);
        if (req.method === "POST" && envDecision) {
          const name = decodeURIComponent(envDecision[1]);
          const decision = envDecision[2] === "approve" ? "approved" : "rejected";
          const body = await readRequestBody(req, res, "decision body too large");
          if (body === null) return;
          const parsed = parseOptionalJsonObject(body, res);
          if (!parsed) return;
          try {
            const expected = {
              script_revision: typeof parsed.script_revision === "number" ? parsed.script_revision : undefined,
              script_sha256: typeof parsed.script_sha256 === "string" ? parsed.script_sha256 : undefined,
            };
            const ev = await daemon.appendEnvDecision(name, decision, expected, principal);
            sendJson(res, 201, {
              ok: true,
              type: ev.type,
              environment: name,
              script_revision: ev.payload.script_revision ?? null,
              script_sha256: ev.payload.script_sha256 ?? null,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof EnvDecisionConflictError ? 409
              : err instanceof EnvDecisionValidationError ? 400
              : msg.startsWith("unknown environment") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        // ---- environment management: publish, archive, unarchive ----
        const envPublish = path.match(/^\/api\/environments\/([^/]+)\/publish$/);
        if (req.method === "POST" && envPublish) {
          const name = decodeURIComponent(envPublish[1]);
          const body = await readRequestBody(req, res, "publish body too large");
          if (body === null) return;
          const parsed = parseOptionalJsonObject(body, res);
          if (!parsed) return;
          try {
            const expected = {
              script_revision: typeof parsed.script_revision === "number" ? parsed.script_revision : undefined,
              script_sha256: typeof parsed.script_sha256 === "string" ? parsed.script_sha256 : undefined,
            };
            const result = await daemon.publishEnvironmentFromDashboard(name, expected, principal);
            sendJson(res, 202, { ok: true, ...result });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof EnvDecisionConflictError || err instanceof EnvManagementConflictError ? 409
              : err instanceof EnvDecisionValidationError || err instanceof EnvManagementValidationError ? 400
              : msg.startsWith("unknown environment") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        const envArchive = path.match(/^\/api\/environments\/([^/]+)\/(archive|unarchive)$/);
        if (req.method === "POST" && envArchive) {
          const name = decodeURIComponent(envArchive[1]);
          const archived = envArchive[2] === "archive";
          try {
            const ev = await daemon.setEnvironmentArchived(name, archived, principal);
            sendJson(res, 201, { ok: true, environment: name, archived, seq: ev.seq, type: ev.type });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const status =
              err instanceof EnvManagementConflictError ? 409
              : err instanceof EnvManagementValidationError ? 400
              : msg.startsWith("unknown environment") ? 404
              : 400;
            sendJson(res, status, { error: msg });
          }
          return;
        }

        // ---- vault scoping: permitted dashboard input #3 ----
        // POST /api/environments/:name/vault-secrets/(bind|unbind) with
        // {"secret_name": "CAC_VAULT_..."} appends exactly one
        // env.secret_bound / env.secret_unbound event. Names only.
        const vaultBind = path.match(/^\/api\/environments\/([^/]+)\/vault-secrets\/(bind|unbind)$/);
        if (req.method === "POST" && vaultBind) {
          // All principals fall through to daemon checks (ENC-807):
          // the operator binds env-sourced names, a tenant binds only
          // names present under their own tenant.
          const envName = decodeURIComponent(vaultBind[1]);
          const bound = vaultBind[2] === "bind";
          const body = await readRequestBody(req, res, "vault binding body too large");
          if (body === null) return;
          const parsed = parseJsonObject(
            body,
            res,
            "body must be JSON: {\"secret_name\": \"CAC_VAULT_...\"}",
          );
          if (!parsed) return;
          if (typeof parsed.secret_name !== "string" || parsed.secret_name === "") {
            sendJson(res, 400, { error: "secret_name is required" });
            return;
          }
          try {
            const out = await daemon.setVaultBinding(envName, parsed.secret_name, bound, principal);
            sendJson(res, 201, {
              ok: true,
              type: bound ? "env.secret_bound" : "env.secret_unbound",
              environment: out.environment,
              secret_name: out.secret_name,
              bound: out.bound,
              changed: out.changed,
            });
          } catch (err) {
            if (err instanceof VaultValidationError) {
              sendJson(res, 400, { error: err.message });
              return;
            }
            if (err instanceof Error && err.message.startsWith("unknown environment")) {
              sendJson(res, 404, { error: err.message });
              return;
            }
            sendJson(res, 400, { error: err instanceof Error ? err.message : "vault binding failed" });
          }
          return;
        }

        // ---- per-tenant GitHub App installation (ENC-808; the
        // register/unregister mutating routes are commissioned by
        // that ticket, tenant principals only) ----
        if (
          await handleDashboardGitHub({
            daemon,
            principal,
            req,
            res,
            path,
            sendJson,
            readRequestBody,
            parseJsonObject,
          })
        ) {
          return;
        }

        // ---- per-user MCP tokens (ENC-803) ----
        if (
          await handleDashboardMcpTokens({
            daemon,
            principal,
            req,
            res,
            path,
            sendJson,
            readRequestBody,
            parseJsonObject,
          })
        ) {
          return;
        }

        // ---- nothing else exists in this surface ----
        // Unmatched GET /api/* reads as absent (404, same answer a tenant
        // receives for an operator-only route, ENC-804), including a GET
        // on a known POST-only route. Unmatched non-GET /api/* paths and
        // HTML paths reached here read as 405.
        if (isDashboardHtmlPath(path)) {
          sendJson(res, 405, { error: "method not allowed on this route" });
          return;
        }
        if (path.startsWith("/api/")) {
          if (req.method === "GET") {
            sendJson(res, 404, { error: "not found" });
            return;
          }
          sendJson(res, 405, { error: "method not allowed on this route" });
          return;
        }
        sendJson(res, 404, { error: "not found" });
      } catch (err) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host ?? "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;

  return {
    server,
    port,
    resolvePrincipal: async (req: IncomingMessage, url?: URL | string) => {
      const parsed =
        url === undefined
          ? new URL(req.url ?? "/", "http://localhost")
          : typeof url === "string"
            ? new URL(url, "http://localhost")
            : url;
      return resolvePrincipal(req, parsed);
    },
    close: async () => {
      unsubscribe();
      clearInterval(heartbeat);
      for (const client of sseClients) {
        try {
          client.res.end();
        } catch {
          /* already gone */
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
