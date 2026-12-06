// Dashboard v1 (Phase 2): a read-only web UI over the persisted event log,
// served by the daemon over HTTP on its own port (MCP stays on stdio).
//
// Hard rules (design doc §2 principle 1, §5, §8):
//  - Read-only, with exactly TWO permitted inputs, both of which append a
//    single event and perform no action themselves:
//    (1) the intent-note form (Phase 2): POST appends one
//        `intent.note_left` event to a session's log;
//    (2) environment Approve/Reject (Phase 3): POST appends one
//        `env.approved` / `env.rejected` event. Approval is the one human
//        gate in the system (the supply-chain gate, design §5 step 4) —
//        Tensor proposes a setup script, Sean gates it here, and even an
//        approval does nothing until Tensor explicitly calls env.publish.
//    There is no dispatch, kill, steer, or any other mutating control.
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
import {
  dedupeEnvironments,
  formatDuration,
  formatLocalTime,
  formatRelativeTime,
  formatTimestamp,
  resolveDashboardRoute,
  sortSessionsByActivity,
} from "./dashboard-format.js";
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
  /** MCP-over-HTTP mount on /mcp, gated by its OWN bearer credential (never the dashboard password). */
  mcp?: { server: McpServer; token: string };
  /** Broker label shown on the System page (e.g. "cloudflare-queues" or "local"). */
  brokerLabel?: string;
  /** Daemon version shown on the System page. */
  version?: string;
}

export interface RunningDashboard {
  server: Server;
  port: number;
  close(): Promise<void>;
}

const COOKIE_NAME = "cac_token";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const THEME_CSS = `
  :root {
    color-scheme: dark light;
    --bg-base: #0D0E11;
    --bg-subtle: #111216;
    --surface-1: #181A20;
    --surface-2: #1F222A;
    --surface-3: #272A33;
    --border-subtle: #20222E;
    --border-default: #2A2E39;
    --border-strong: #343A48;
    --text-primary: #EDEEF0;
    --text-high: #C5C7DD;
    --text-secondary: #A1A5B0;
    --text-tertiary: #858994;
    --text-faint: #6E7280;
    --accent-base: #7A7CFF;
    --accent-hover: #8D8FFF;
    --accent-active: #5F62B9;
    --accent-border-subtle: #4B4EBF;
    --accent-deep: #3B3BAA;
    --accent-muted-bg: rgba(122, 124, 255, 0.15);
    --focus-ring: rgba(122, 124, 255, 0.40);
    --focus-outline: #7A7CFF;
    --on-accent: #0D0E11;
    --accent-tinted-text: #8D8FFF;
    --nav-active-text: #EDEEF0;
    --success: #7DBE8C;
    --success-bg: rgba(125, 190, 140, 0.14);
    --success-border: rgba(125, 190, 140, 0.38);
    --warning: #D9B07A;
    --warning-bg: rgba(217, 176, 122, 0.14);
    --warning-border: rgba(217, 176, 122, 0.38);
    --danger: #E07A7A;
    --danger-bg: rgba(224, 122, 122, 0.14);
    --danger-border: rgba(224, 122, 122, 0.40);
    --info: #7BB5D6;
    --info-bg: rgba(123, 181, 214, 0.14);
    --info-border: rgba(123, 181, 214, 0.38);
    --neutral-bg: rgba(133, 137, 148, 0.14);
    --neutral-border: rgba(133, 137, 148, 0.32);
    --card-shadow: none;
    --code-bg: #111216;
    --glass-top-bg: rgba(13, 14, 17, 0.65);
    --glass-top-border: rgba(42, 46, 57, 0.40);
    --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg-base: #F4F4F8;
      --bg-subtle: #ECECF1;
      --surface-1: #FFFFFF;
      --surface-2: #EFEFF4;
      --surface-3: #FFFFFF;
      --border-subtle: #E2E2EA;
      --border-default: #C6C7D1;
      --border-strong: #83858F;
      --text-primary: #1B1C22;
      --text-high: #2C2E3E;
      --text-secondary: #494B5C;
      --text-tertiary: #63667A;
      --text-faint: #83868F;
      --accent-base: #5457E8;
      --accent-hover: #4849D6;
      --accent-active: #3739B8;
      --accent-border-subtle: #7A7CFF;
      --accent-deep: #2F31A0;
      --accent-muted-bg: rgba(84, 87, 232, 0.12);
      --focus-ring: rgba(84, 87, 232, 0.60);
      --focus-outline: #5457E8;
      --on-accent: #FFFFFF;
      --accent-tinted-text: #2F31A0;
      --nav-active-text: #2F31A0;
      --success: #2E7D43;
      --success-bg: rgba(46, 125, 67, 0.10);
      --success-border: rgba(46, 125, 67, 0.34);
      --warning: #9C6B10;
      --warning-bg: rgba(156, 107, 16, 0.10);
      --warning-border: rgba(156, 107, 16, 0.34);
      --danger: #C02E3A;
      --danger-bg: rgba(192, 46, 58, 0.10);
      --danger-border: rgba(192, 46, 58, 0.34);
      --info: #1F6FB4;
      --info-bg: rgba(31, 111, 180, 0.10);
      --info-border: rgba(31, 111, 180, 0.34);
      --neutral-bg: rgba(99, 102, 122, 0.10);
      --neutral-border: rgba(99, 102, 122, 0.28);
      --card-shadow: 0 1px 2px rgba(27, 28, 34, 0.04), 0 4px 12px rgba(27, 28, 34, 0.03);
      --code-bg: #F4F4F8;
      --glass-top-bg: rgba(244, 244, 248, 0.72);
      --glass-top-border: rgba(198, 199, 209, 0.70);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg-base);
    color: var(--text-primary);
    font: 400 14px/1.5 var(--font-sans);
    -webkit-font-smoothing: antialiased;
  }
  a { color: var(--accent-base); text-decoration: none; }
  a:hover { color: var(--accent-hover); text-decoration: underline; }
  a:focus-visible, button:focus-visible, input:focus-visible, textarea:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--focus-outline);
    outline-offset: 2px;
    box-shadow: 0 0 0 4px var(--focus-ring);
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    min-height: 40px;
    padding: 8px 18px;
    border-radius: 9999px;
    border: 1px solid var(--border-strong);
    background: var(--surface-2);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-size: 14px;
    font-weight: 500;
    line-height: 1.25;
    cursor: pointer;
    transition: border-radius 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), transform 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), background-color 120ms ease, border-color 120ms ease;
  }
  button:hover:not(:disabled) {
    background: var(--surface-3);
    border-color: var(--accent-base);
  }
  button:not(:disabled):active {
    border-radius: 12px;
    transform: scale(0.96);
  }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-primary {
    background: var(--accent-base);
    color: var(--on-accent);
    border-color: transparent;
  }
  .btn-primary:hover:not(:disabled) {
    background: var(--accent-hover);
    border-color: transparent;
  }
  .btn-primary:not(:disabled):active {
    background: var(--accent-active);
  }
  .btn-approve {
    background: var(--success-bg);
    color: var(--success);
    border-color: var(--success-border);
  }
  .btn-approve:hover:not(:disabled) {
    background: var(--success-bg);
    border-color: var(--success);
  }
  .btn-reject {
    background: var(--danger-bg);
    color: var(--danger);
    border-color: var(--danger-border);
  }
  .btn-reject:hover:not(:disabled) {
    background: var(--danger-bg);
    border-color: var(--danger);
  }
  @media (pointer: coarse) {
    button { min-height: 48px; }
  }
  @media (prefers-reduced-motion: reduce) {
    button { transition: none; }
    button:not(:disabled):active { transform: none; }
  }
  input[type="password"], textarea {
    width: 100%;
    background: var(--code-bg);
    color: var(--text-primary);
    border: 1px solid var(--border-default);
    border-radius: 12px;
    padding: 10px 12px;
    font-size: 14px;
    line-height: 1.45;
  }
  input[type="password"] { font-family: var(--font-sans); min-height: 44px; }
  textarea { font-family: var(--font-mono); min-height: 76px; resize: vertical; }
  input[type="password"]:focus, textarea:focus { border-color: var(--accent-base); }
  .login-shell {
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 24px 16px;
  }
  .login-card {
    width: 100%;
    max-width: 380px;
    background: var(--surface-1);
    border: 1px solid var(--border-default);
    border-radius: 16px;
    padding: 24px;
    box-shadow: var(--card-shadow);
    display: grid;
    gap: 16px;
  }
  .login-brand {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent-base);
  }
  .login-card h1 {
    font-size: 22px;
    line-height: 28px;
    font-weight: 600;
    margin: 0;
    color: var(--text-primary);
  }
  .login-form { display: grid; gap: 16px; }
  .login-field { display: grid; gap: 6px; font-size: 14px; font-weight: 500; color: var(--text-secondary); }
  .login-error {
    margin: 0;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--danger-bg);
    border: 1px solid var(--danger-border);
    color: var(--danger);
    font-size: 13px;
    font-weight: 500;
  }
`;

function loginPage(error?: string): string {
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="dark light"><title>CAC dashboard: Log in</title>` +
    `<style>${THEME_CSS}</style></head>` +
    `<body><main class="login-shell"><div class="login-card">` +
    `<div><div class="login-brand">CAC</div><h1>CAC dashboard</h1></div>` +
    `<form method="post" action="/login" class="login-form">` +
    (error ? `<p role="alert" class="login-error">${escapeHtml(error)}</p>` : "") +
    `<label class="login-field">Password` +
    `<input type="password" name="password" autocomplete="current-password" required autofocus></label>` +
    `<button type="submit" class="btn-primary">Log in</button>` +
    `</form></div></main></body></html>`
  );
}

function tokenMatches(provided: string | null, expected: string): boolean {
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function requestToken(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice("Bearer ".length);
  // An explicit ?token= in the URL outranks the cookie: it is a deliberate
  // credential presentation (the login link), and a stale or wrong cookie
  // must not shadow it — that combination locked the owner out of the live
  // dashboard on 2026-12-05 even with the correct token in the URL.
  const query = url.searchParams.get("token");
  if (query) return query;
  const cookie = req.headers.cookie;
  if (cookie) {
    for (const part of cookie.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === COOKIE_NAME) return rest.join("=");
    }
  }
  return null;
}

function isDashboardHtmlPath(path: string): boolean {
  return resolveDashboardRoute(path) !== null;
}

function sessionSummary(s: SessionState, daemon: Daemon): Record<string, unknown> {
  const doneTodos = s.todos.filter((t) => t.status === "done").length;
  return {
    session_id: s.session_id,
    kind: s.kind,
    status: s.status,
    live: daemon.isSessionLive(s.session_id),
    archived: s.archived,
    archived_at: s.archived_at,
    environment: s.environment,
    project: s.project,
    provider: s.provider,
    created_at: s.created_at,
    last_activity_at: s.last_activity_at,
    event_count: s.event_count,
    waiting_question: s.waiting ? s.waiting.question : null,
    todo_progress: { done: doneTodos, total: s.todos.length },
    last_error: s.failure ? s.failure.error : null,
    completion_summary: s.completion ? s.completion.summary : null,
  };
}

function enrichEnvironment(
  env: EnvironmentState,
  sessions: readonly SessionState[],
  daemon: Daemon,
): Record<string, unknown> {
  let sessionCount = 0;
  let liveSessionCount = 0;
  for (const s of sessions) {
    if (s.environment !== env.name) continue;
    sessionCount += 1;
    if (daemon.isSessionLive(s.session_id)) liveSessionCount += 1;
  }
  const setupSessionLive = env.setup_session_id ? daemon.isSessionLive(env.setup_session_id) : false;
  return {
    ...env,
    session_count: sessionCount,
    live_session_count: liveSessionCount,
    setup_session_live: setupSessionLive,
  };
}

const MAX_SSE_CLIENTS = 32;

export async function startDashboard(daemon: Daemon, opts: DashboardOptions): Promise<RunningDashboard> {
  if (!opts.token && !opts.passwordHash) {
    throw new Error("dashboard requires a credential (legacy token or passwordHash)");
  }
  const throttle = new AuthThrottle();
  const hashMode = !!opts.passwordHash;
  /** Login sessions (hash mode): session id -> expiry epoch ms. In-memory: a daemon restart asks for one fresh login. */
  const loginSessions = new Map<string, number>();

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

  const checkAuth = async (req: IncomingMessage, url: URL): Promise<boolean> => {
    if (hashMode) {
      const sid = cookieValue(req);
      if (sid) {
        const exp = loginSessions.get(sid);
        if (exp !== undefined && exp > Date.now()) return true;
        if (exp !== undefined) loginSessions.delete(sid);
      }
      const auth = req.headers.authorization;
      if (auth?.startsWith("Bearer ")) return verifyPassword(auth.slice("Bearer ".length), opts.passwordHash!);
      return false;
    }
    return tokenMatches(requestToken(req, url), opts.token!);
  };

  const sseClients = new Set<ServerResponse>();
  const unsubscribe = daemon.store.onAppend((ev: SessionEvent) => {
    if (ev.tenant_id !== daemon.tenantId) return;
    const line = `data: ${JSON.stringify({
      session_id: ev.session_id,
      seq: ev.seq,
      type: ev.type,
      ts: ev.ts,
    })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  });
  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": heartbeat\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25_000);
  heartbeat.unref();

  const sendJson = (res: ServerResponse, status: number, value: unknown): void => {
    const body = JSON.stringify(value);
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(body);
  };

  const readRequestBody = async (req: IncomingMessage, res: ServerResponse, tooLargeMsg: string): Promise<string | null> => {
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16_384) {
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
        await handleMcpHttpRequest(opts.mcp.server, opts.mcp.token, req, res, throttle);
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
        res.end(loginPage());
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
          loginSessions.set(sid, Date.now() + SESSION_TTL_MS);
          res.writeHead(302, {
            "set-cookie": `${COOKIE_NAME}=${sid}; HttpOnly; Secure; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`,
            location: "/",
          });
          res.end();
          return;
        }
        await sleep(throttle.recordFailure(clientKey(req, "login")));
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(loginPage("Wrong password. Try again."));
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

      // ---- wake feed: its own scoped machine credential ----
      // The wake token is Bearer-only (never a cookie or a query param)
      // and opens exactly the two hook routes; everything else still
      // requires full dashboard auth.
      const isWakeRoute = path === "/api/wake" || /^\/api\/wake\/\d+\/delivered$/.test(path);
      const authz = req.headers.authorization;
      const bearer = authz?.startsWith("Bearer ") ? authz.slice("Bearer ".length) : null;
      const wakeAuthed = isWakeRoute && !!opts.wakeToken && tokenMatches(bearer, opts.wakeToken);

      // ---- auth: every other route, no exceptions ----
      if (!wakeAuthed && !(await checkAuth(req, url))) {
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
        // ---- HTML shell (sessions, detail, environments, system share one shell; JS routes by path) ----
        if (req.method === "GET" && resolveDashboardRoute(path) !== null) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(PAGE);
          return;
        }

        // ---- JSON API (folds of the persisted log) ----
        if (req.method === "GET" && path === "/api/sessions") {
          sendJson(res, 200, daemon.listSessionStates().map((s) => sessionSummary(s, daemon)));
          return;
        }
        if (req.method === "GET" && path === "/api/environments") {
          const sessions = daemon.listSessionStates();
          sendJson(
            res,
            200,
            daemon.listEnvironmentStates().map((e) => enrichEnvironment(e, sessions, daemon)),
          );
          return;
        }
        const apiEnv = path.match(/^\/api\/environments\/([^/]+)$/);
        if (req.method === "GET" && apiEnv) {
          const state = daemon.getEnvironmentState(decodeURIComponent(apiEnv[1]));
          if (!state) {
            sendJson(res, 404, { error: "unknown environment" });
            return;
          }
          sendJson(res, 200, enrichEnvironment(state, daemon.listSessionStates(), daemon));
          return;
        }
        const apiSessionEvents = path.match(/^\/api\/sessions\/([^/]+)\/events$/);
        if (req.method === "GET" && apiSessionEvents) {
          const sessionId = decodeURIComponent(apiSessionEvents[1]);
          const events = daemon.getSessionEvents(sessionId);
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
          const state = daemon.getState(sessionId);
          if (!state) {
            sendJson(res, 404, { error: "unknown session" });
            return;
          }
          sendJson(res, 200, { ...state, live: daemon.isSessionLive(sessionId) });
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
          sseClients.add(res);
          req.on("close", () => sseClients.delete(res));
          return;
        }

        // ---- Phase 4: system section data (broker DLQ, providers, wakes) ----
        if (req.method === "GET" && path === "/api/system") {
          const dlq = await daemon.listDlq();
          const sessions = daemon.listSessionStates();
          const envs = daemon.listEnvironmentStates();
          const wakes = daemon.listAllWakeRecords();
          const pendingWakes = wakes.filter((w) => !w.delivered).length;
          const recentWakes = wakes.slice(-25).reverse();
          sendJson(res, 200, {
            dlq_count: dlq.length,
            dlq,
            version: opts.version ?? "0.0.0",
            tenant_id: daemon.tenantId,
            started_at: daemon.startedAt,
            uptime_ms: Math.max(0, Date.now() - Date.parse(daemon.startedAt)),
            broker: opts.brokerLabel ?? "local",
            sse_clients: sseClients.size,
            providers: daemon.providerStatus(),
            counts: {
              sessions_total: sessions.length,
              sessions_live: daemon.liveSessionCount(),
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

        // ---- Phase 4: hook feed (machine endpoints, not UI controls) ----
        if (req.method === "GET" && path === "/api/wake") {
          sendJson(res, 200, daemon.listPendingWakes());
          return;
        }
        const wakeDelivered = path.match(/^\/api\/wake\/(\d+)\/delivered$/);
        if (req.method === "POST" && wakeDelivered) {
          const id = Number.parseInt(wakeDelivered[1], 10);
          if (!daemon.markWakeDelivered(id)) {
            sendJson(res, 404, { error: `no undelivered wake record ${id}` });
            return;
          }
          sendJson(res, 200, { ok: true, id });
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
            const ev = await daemon.addIntentNote(sessionId, text);
            sendJson(res, 201, { ok: true, seq: ev.seq, type: ev.type });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            sendJson(res, msg.startsWith("unknown session") ? 404 : 400, { error: msg });
          }
          return;
        }

        // ---- session management: stop, archive, unarchive ----
        const sessionStop = path.match(/^\/api\/sessions\/([^/]+)\/stop$/);
        if (req.method === "POST" && sessionStop) {
          const sessionId = decodeURIComponent(sessionStop[1]);
          try {
            const result = await daemon.stopSessionFromDashboard(sessionId);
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
            const ev = await daemon.setSessionArchived(sessionId, archived);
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
            const ev = await daemon.appendEnvDecision(name, decision, expected);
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
            const result = await daemon.publishEnvironmentFromDashboard(name, expected);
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
            const ev = await daemon.setEnvironmentArchived(name, archived);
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

        // ---- nothing else exists in this surface ----
        if (path.startsWith("/api/") || isDashboardHtmlPath(path)) {
          sendJson(res, 405, {
            error:
              "method not allowed: permitted writes are POST /api/sessions/:id/(notes|stop|archive|unarchive), POST /api/environments/:name/(approve|reject|publish|archive|unarchive), and POST /api/wake/:id/delivered",
          });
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
    close: async () => {
      unsubscribe();
      clearInterval(heartbeat);
      for (const res of sseClients) {
        try {
          res.end();
        } catch {
          /* already gone */
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// The page. Plain HTML/CSS/JS, no frameworks. All session and environment
// content is rendered with textContent (never innerHTML) so
// commands/messages/scripts cannot inject markup. The only buttons in the
// page are the two permitted inputs: the intent-note submit and, for
// pending_approval environments, Approve/Reject.
// ---------------------------------------------------------------------------

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>CAC session harness</title>
<style>
  ${THEME_CSS}
  header {
    position: sticky;
    top: 0;
    z-index: 20;
    min-height: 64px;
    padding: 12px 16px;
    border-radius: 0;
    background: var(--glass-top-bg);
    backdrop-filter: blur(24px) saturate(140%);
    -webkit-backdrop-filter: blur(24px) saturate(140%);
    border-bottom: 1px solid var(--glass-top-border);
    display: flex;
    gap: 16px;
    align-items: center;
  }
  @supports not (backdrop-filter: blur(1px)) {
    header { background: var(--bg-subtle); }
  }
  header .brand {
    color: var(--accent-base);
    font-weight: 700;
    font-size: 16px;
    letter-spacing: 0.08em;
  }
  header .sub { color: var(--text-tertiary); font-size: 12px; }
  header nav { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  header nav a {
    display: inline-flex;
    align-items: center;
    min-height: 32px;
    padding: 4px 12px;
    border-radius: 9999px;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-tertiary);
    text-decoration: none;
    transition: border-radius 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), transform 140ms cubic-bezier(0.2, 0.9, 0.3, 1.15), background-color 120ms ease, color 120ms ease;
  }
  header nav a:hover { background: var(--surface-2); color: var(--text-primary); text-decoration: none; }
  header nav a:active { border-radius: 12px; transform: scale(0.96); }
  header nav a.active { background: var(--accent-muted-bg); color: var(--nav-active-text); font-weight: 600; }
  .skip-link {
    position: absolute;
    left: -9999px;
    top: 8px;
    z-index: 30;
    padding: 8px 16px;
    border-radius: 9999px;
    background: var(--accent-base);
    color: var(--on-accent);
    font-weight: 600;
  }
  .skip-link:focus-visible { left: 16px; }
  header .live {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 9999px;
    border: 1px solid var(--border-subtle);
    background: var(--surface-1);
    color: var(--text-tertiary);
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
  }
  .live-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--text-faint);
    flex-shrink: 0;
  }
  header .live.on { color: var(--success); border-color: var(--success-border); background: var(--success-bg); }
  header .live.on .live-dot { background: var(--success); animation: live-pulse 2.2s ease-in-out infinite; }
  header .live.off { color: var(--danger); border-color: var(--danger-border); background: var(--danger-bg); }
  header .live.off .live-dot { background: var(--danger); }
  @keyframes live-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.45; transform: scale(0.85); }
  }
  @media (prefers-reduced-motion: reduce) {
    header .live.on .live-dot { animation: none; }
    header nav a { transition: none; }
    header nav a:active { transform: none; }
  }
  main { padding: 16px; max-width: 1100px; margin: 0 auto; }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .table-wrap { width: 100%; overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--border-subtle); vertical-align: middle; }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: var(--surface-2); }
  th { color: var(--text-tertiary); font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; }
  .trunc {
    display: inline-block;
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    vertical-align: bottom;
  }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px;
    border: 1px solid var(--neutral-border);
    background: var(--neutral-bg);
    border-radius: 9999px;
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
  }
  .badge::before {
    content: "";
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
    flex-shrink: 0;
  }
  .st-provisioning { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
  .st-running { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
  .st-waiting { color: var(--warning); background: var(--warning-bg); border-color: var(--warning-border); }
  .st-failed { color: var(--danger); background: var(--danger-bg); border-color: var(--danger-border); }
  .st-done { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
  .st-idle, .st-stopped { color: var(--text-tertiary); background: var(--neutral-bg); border-color: var(--neutral-border); }
  .st-draft { color: var(--text-tertiary); background: var(--neutral-bg); border-color: var(--neutral-border); }
  .st-pending_approval { color: var(--warning); background: var(--warning-bg); border-color: var(--warning-border); }
  .st-approved { color: var(--success); background: var(--success-bg); border-color: var(--success-border); }
  .st-publishing { color: var(--accent-tinted-text); background: var(--accent-muted-bg); border-color: var(--accent-border-subtle); }
  .st-published { color: var(--info); background: var(--info-bg); border-color: var(--info-border); }
  pre.script {
    margin: 8px 0;
    padding: 12px;
    background: var(--code-bg);
    border: 1px solid var(--border-subtle);
    border-radius: 8px;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 320px;
    overflow: auto;
    font-family: var(--font-mono);
    font-size: 12px;
    line-height: 1.5;
  }
  .env-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
  .env-script-block { margin-top: 8px; }
  .env-script-label { font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 4px; }
  .env-error {
    margin: 8px 0;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--danger-border);
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .env-publishing {
    margin: 8px 0;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--accent-border-subtle);
    background: var(--accent-muted-bg);
    color: var(--accent-tinted-text);
    font-size: 12px;
  }
  .note-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
  .detail-head {
    display: flex;
    flex-wrap: wrap;
    gap: 8px 12px;
    align-items: center;
    margin: 0 0 16px;
  }
  .detail-head .back-link { margin-left: auto; font-size: 13px; font-weight: 500; }
  .muted { color: var(--text-tertiary); }
  .small { font-size: 12px; }
  section {
    border: 1px solid var(--border-default);
    border-radius: 14px;
    margin: 0 0 16px;
    background: var(--surface-1);
    box-shadow: var(--card-shadow);
    overflow: hidden;
  }
  section > h2 {
    margin: 0;
    padding: 12px 16px;
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--text-secondary);
    border-bottom: 1px solid var(--border-subtle);
  }
  section > .body { padding: 12px 16px; }
  .todo-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .todo-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--border-subtle);
    background: var(--bg-subtle);
  }
  .todo-ind { width: 16px; text-align: center; font-weight: 700; flex-shrink: 0; }
  .todo-text { flex: 1; min-width: 0; word-break: break-word; }
  .todo-done .todo-ind { color: var(--success); }
  .todo-done .todo-text { color: var(--text-tertiary); text-decoration: line-through; }
  .todo-in-progress {
    background: var(--warning-bg);
    border-color: var(--warning-border);
    border-left: 3px solid var(--warning);
  }
  .todo-in-progress .todo-ind { color: var(--warning); }
  .todo-in-progress .todo-text { color: var(--text-primary); font-weight: 500; }
  .todo-pending .todo-ind { color: var(--text-faint); }
  .todo-pending .todo-text { color: var(--text-secondary); }
  .msg { padding: 8px 0; border-bottom: 1px dashed var(--border-subtle); white-space: pre-wrap; word-break: break-word; }
  .msg:last-child { border-bottom: none; }
  .msg .ts, .call .ts, td .ts { color: var(--text-tertiary); font-size: 12px; margin-right: 8px; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .call { padding: 8px 0; border-bottom: 1px dashed var(--border-subtle); word-break: break-word; }
  .call:last-child { border-bottom: none; }
  .call .tool { color: var(--text-primary); font-family: var(--font-mono); font-weight: 600; }
  .call .target { color: var(--info); font-family: var(--font-mono); }
  .call .meta { color: var(--text-tertiary); font-size: 12px; font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .exit-ok { color: var(--success); font-weight: 500; }
  .exit-fail { color: var(--danger); font-weight: 600; }
  .exit-run { color: var(--warning); font-weight: 500; }
  .call .err { color: var(--danger); }
  .note { padding: 8px 0; border-bottom: 1px dashed var(--border-subtle); white-space: pre-wrap; }
  section.waiting { border-color: var(--warning-border); }
  section.waiting > h2 { color: var(--warning); border-bottom-color: var(--warning-border); background: var(--warning-bg); }
  .waiting-q { font-size: 16px; font-weight: 500; white-space: pre-wrap; word-break: break-word; color: var(--text-primary); }
  section.dlq-alert { border-color: var(--danger-border); }
  section.dlq-alert > h2 { color: var(--danger); border-bottom-color: var(--danger-border); background: var(--danger-bg); }
  .err { color: var(--danger); }
  @media (max-width: 640px) {
    header { flex-wrap: wrap; gap: 8px 12px; padding: 10px 12px; }
    header .sub { display: none; }
    main { padding: 12px; }
    section > .body { padding: 12px; }
    table.sessions-table thead {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
    }
    table.sessions-table tbody tr {
      display: block;
      padding: 10px 0;
      border-bottom: 1px solid var(--border-default);
    }
    table.sessions-table tbody tr:last-child { border-bottom: none; }
    table.sessions-table tbody tr:hover td { background: transparent; }
    table.sessions-table tbody td {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 4px 0;
      border-bottom: none;
      text-align: right;
    }
    table.sessions-table tbody td::before {
      content: attr(data-label);
      color: var(--text-tertiary);
      font-size: 12px;
      font-weight: 600;
      text-align: left;
      flex-shrink: 0;
    }
    .trunc { max-width: 60vw; text-align: right; }
    .detail-head .back-link { margin-left: 0; }
    .env-actions button, .note-actions button { flex: 1 1 auto; }
  }
</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header>
  <span class="brand">CAC</span>
  <span class="sub">Read-only session log</span>
  <nav aria-label="Primary"><a id="nav-sessions" href="/">Sessions</a><a id="nav-envs" href="/environments">Environments</a><a id="nav-system" href="/system">System</a></nav>
  <span class="live" id="live" aria-live="polite"><span class="live-dot" aria-hidden="true"></span><span id="live-text">Connecting...</span></span>
</header>
<main id="main" tabindex="-1"><p class="muted">Loading...</p></main>
<script>
"use strict";
const main = document.getElementById("main");
const liveEl = document.getElementById("live");
const liveTextEl = document.getElementById("live-text");
const navSessions = document.getElementById("nav-sessions");
const navEnvs = document.getElementById("nav-envs");
const navSystem = document.getElementById("nav-system");
${formatLocalTime.toString()}
${formatRelativeTime.toString()}
${formatTimestamp.toString()}
${formatDuration.toString()}
${sortSessionsByActivity.toString()}
${resolveDashboardRoute.toString()}
${dedupeEnvironments.toString()}
function setNavState(link, active) {
  if (!link) return;
  link.classList.toggle("active", active);
  if (active) link.setAttribute("aria-current", "page");
  else link.removeAttribute("aria-current");
}
function updateNav(route) {
  const page = route ? route.page : "sessions";
  setNavState(navSessions, page === "sessions" || page === "session_detail");
  setNavState(navEnvs, page === "environments");
  setNavState(navSystem, page === "system");
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function timeEl(iso, includeRelative, cls) {
  if (!iso) return el("span", cls || "muted", "-");
  const fmt = formatTimestamp(iso, { includeRelative: !!includeRelative });
  const t = el("time", cls || null, fmt.text);
  t.dateTime = iso;
  t.title = fmt.title;
  if (includeRelative) t.dataset.rel = "1";
  return t;
}
function refreshRelativeTimes() {
  for (const t of document.querySelectorAll('time[data-rel="1"]')) {
    const iso = t.getAttribute("datetime");
    if (iso) t.textContent = formatTimestamp(iso, { includeRelative: true }).text;
  }
}
async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let msg = path + " -> " + r.status;
    try {
      const errBody = await r.json();
      if (errBody && errBody.error) msg = errBody.error;
    } catch {}
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  return r.json();
}
function badge(status) {
  const label = String(status || "unknown").replace(/_/g, " ");
  const b = el("span", "badge st-" + status, label);
  return b;
}
function truncCell(label, value) {
  const td = el("td");
  td.dataset.label = label;
  if (!value) {
    td.appendChild(el("span", "muted", "-"));
    return td;
  }
  const s = el("span", "trunc", value);
  s.title = value;
  td.appendChild(s);
  return td;
}
function sectionEl(title) {
  const s = el("section");
  s.appendChild(el("h2", null, title));
  const body = el("div", "body");
  s.appendChild(body);
  return { s, body };
}

async function renderSessionsPage(seq) {
  const sessions = sortSessionsByActivity(await api("/api/sessions"));
  if (seq !== renderSeq) return;
  document.title = "CAC: Sessions";
  const { s, body } = sectionEl("Sessions");
  if (!sessions.length) {
    body.appendChild(el("p", "muted", "No sessions yet. Start a session through MCP and it shows up here."));
  } else {
    const wrap = el("div", "table-wrap");
    const table = el("table", "sessions-table");
    const thead = el("thead");
    const head = el("tr");
    for (const h of ["Status", "Project", "Environment", "Provider", "Last activity", "Events", "Session"]) head.appendChild(el("th", null, h));
    thead.appendChild(head);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const sess of sessions) {
      const tr = el("tr");
      const tdStatus = el("td"); tdStatus.dataset.label = "Status"; tdStatus.appendChild(badge(sess.status)); tr.appendChild(tdStatus);
      tr.appendChild(truncCell("Project", sess.project));
      tr.appendChild(truncCell("Environment", sess.environment));
      tr.appendChild(truncCell("Provider", sess.provider));
      const tdLast = el("td", "muted small");
      tdLast.dataset.label = "Last activity";
      tdLast.appendChild(timeEl(sess.last_activity_at, true, "ts"));
      tr.appendChild(tdLast);
      const tdEvents = el("td", "mono");
      tdEvents.dataset.label = "Events";
      tdEvents.textContent = String(sess.event_count);
      tr.appendChild(tdEvents);
      const tdId = el("td");
      tdId.dataset.label = "Session";
      const a = el("a", "mono", sess.session_id.slice(0, 8) + "…");
      a.href = "/sessions/" + encodeURIComponent(sess.session_id);
      a.title = sess.session_id;
      tdId.appendChild(a);
      tr.appendChild(tdId);
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    body.appendChild(wrap);
  }
  main.replaceChildren(s);
}

// System view (Phase 4): the broker dead-letter queue, read-only.
// Dead-lettered events are shown as a system warning (design §7) instead
// of vanishing: session, seq, type, attempts, and the last error.
function buildSystemSection(sys) {
  const dlq = (sys && sys.dlq) || [];
  const { s, body } = sectionEl("System");
  if (!dlq.length) {
    body.appendChild(el("p", "muted", "Dead-letter queue is empty. Every published event landed in the log."));
    return s;
  }
  s.classList.add("dlq-alert");
  body.appendChild(el("p", "err", dlq.length + " dead-lettered " + (dlq.length === 1 ? "message" : "messages") + ". " + (dlq.length === 1 ? "This event" : "These events") + " failed validation and stayed out of the log."));
  for (const m of dlq) {
    const d = el("div", "call");
    d.appendChild(el("span", "tool", m.type));
    const meta = el("span", "meta", "  · session " + String(m.session_id).slice(0, 8) + "… · seq " + m.seq + " · attempts " + m.attempts + " · dead-lettered ");
    meta.appendChild(timeEl(m.dead_lettered_at, true));
    d.appendChild(meta);
    d.appendChild(el("div", "err small", m.last_error || ""));
    body.appendChild(d);
  }
  return s;
}

async function renderSystemPage(seq) {
  const sys = await api("/api/system");
  if (seq !== renderSeq) return;
  document.title = "CAC: System";
  main.replaceChildren(buildSystemSection(sys));
}

// Environments view (Phase 3): every environment, its folded status, its
// published version, and its current setup script as text. Approve/Reject
// buttons appear ONLY for pending_approval environments; each appends
// exactly one env.approved / env.rejected event and nothing else happens;
// publishing is still Tensor's explicit env.publish call afterwards.
function shortSha(sha) {
  return sha ? String(sha).slice(0, 12) : "";
}
function buildEnvironmentsSection(envs) {
  const { s, body } = sectionEl("Environments");
  if (!envs.length) {
    body.appendChild(el("p", "muted", "No environments yet. Tensor starts them with env.setup_start."));
    return s;
  }
  for (const env of envs) {
    const wrap = el("div", "call");
    const head = el("div");
    head.appendChild(el("span", "tool", env.name));
    head.appendChild(el("span", null, "  "));
    head.appendChild(badge(env.status));
    const meta = [];
    meta.push(env.provider || "");
    meta.push(env.version > 0 ? "v" + env.version + " published" : "unpublished");
    if (env.script_revision) meta.push("script rev " + env.script_revision + " of " + env.script_history.length);
    const metaEl = el("span", "meta", "  · " + meta.filter(Boolean).join(" · "));
    const envTs = env.updated_at || env.created_at;
    if (envTs) {
      metaEl.appendChild(document.createTextNode(env.updated_at ? " · updated " : " · created "));
      metaEl.appendChild(timeEl(envTs, true));
    }
    head.appendChild(metaEl);
    wrap.appendChild(head);

    if (env.status === "publishing") {
      const pub = env.publishing || {};
      const pubBox = el("div", "env-publishing");
      const pubParts = ["Clean-room verification running"];
      if (pub.script_revision != null) pubParts.push("rev " + pub.script_revision);
      if (pub.target_version != null) pubParts.push("v" + pub.target_version);
      const line = el("div", null, pubParts.join(" · ") + (pub.started_at ? " · started " : ""));
      if (pub.started_at) line.appendChild(timeEl(pub.started_at, true));
      pubBox.appendChild(line);
      wrap.appendChild(pubBox);
    }

    if (env.last_publish_error) {
      const pe = env.last_publish_error;
      const errBox = el("div", "env-error");
      const errHead = ["Publish verification failed"];
      if (pe.script_revision != null) errHead.push("rev " + pe.script_revision);
      if (pe.exit_code != null) errHead.push("exit " + pe.exit_code);
      if (pe.duration_ms != null) errHead.push(formatDuration(pe.duration_ms));
      const headLine = el("div", null, errHead.join(" · ") + (pe.at ? " · " : ""));
      if (pe.at) headLine.appendChild(timeEl(pe.at, true));
      errBox.appendChild(headLine);
      if (pe.message) errBox.appendChild(el("div", "mono", pe.message));
      wrap.appendChild(errBox);
    }

    const hasPublishedScript = env.version > 0 && env.published_script != null;
    const draftDiffersFromPublished =
      hasPublishedScript &&
      (env.status !== "published" ||
        (env.published_script_revision != null && env.script_revision !== env.published_script_revision) ||
        (env.published_script_sha256 && env.script_sha256 && env.script_sha256 !== env.published_script_sha256));

    if (hasPublishedScript) {
      const pubBlock = el("div", "env-script-block");
      const pubParts = ["Published script (v" + env.version];
      if (env.published_script_revision != null) pubParts.push("rev " + env.published_script_revision);
      if (env.published_script_sha256) pubParts.push("sha256 " + shortSha(env.published_script_sha256));
      const pubLabel = el("div", "env-script-label", pubParts.join(" · ") + ")");
      if (env.published_script_sha256) pubLabel.title = env.published_script_sha256;
      pubBlock.appendChild(pubLabel);
      pubBlock.appendChild(el("pre", "script", env.published_script));
      wrap.appendChild(pubBlock);
    }

    if (!hasPublishedScript || draftDiffersFromPublished) {
      const curBlock = el("div", "env-script-block");
      const pubInfo = env.publishing || null;
      const curSha = (pubInfo && pubInfo.script_sha256) || env.pending_script_sha256 || env.approved_script_sha256 || env.script_sha256;
      const curRev = (pubInfo && pubInfo.script_revision) || env.pending_script_revision || env.approved_script_revision || env.script_revision;
      const roleLabel =
        env.status === "pending_approval" ? "Pending approval script"
        : env.status === "publishing" ? "Verifying script"
        : env.status === "approved" ? "Approved script"
        : hasPublishedScript ? "Draft script (unpublished)"
        : "Setup script";
      if (env.current_script != null) {
        const curParts = [roleLabel];
        if (curRev) curParts.push("rev " + curRev);
        if (curSha) curParts.push("sha256 " + shortSha(curSha));
        const curLabel = el("div", "env-script-label", curParts.join(" · "));
        if (curSha) curLabel.title = curSha;
        curBlock.appendChild(curLabel);
      }
      curBlock.appendChild(el("pre", "script", env.current_script != null ? env.current_script : "No setup script recorded yet."));
      wrap.appendChild(curBlock);
    }

    if (env.status === "pending_approval") {
      const actions = el("div", "env-actions");
      const status = el("span", "muted small", "");
      const pendingRev = env.pending_script_revision != null ? env.pending_script_revision : env.script_revision;
      const pendingSha = env.pending_script_sha256 || env.script_sha256;
      const mkBtn = (label, cls, action) => {
        const b = el("button", cls, label);
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            await api("/api/environments/" + encodeURIComponent(env.name) + "/" + action, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ script_revision: pendingRev, script_sha256: pendingSha }),
            });
            status.textContent = action === "approve" ? "Approved. Event appended to the log." : "Rejected. Event appended to the log.";
            refresh();
          } catch (e) {
            if (e && e.status === 409) {
              status.textContent = "Script changed before approval saved. Reloading the latest revision.";
              refresh();
            } else {
              status.textContent = "Save failed (" + e.message + "). Try again.";
              b.disabled = false;
            }
          }
        });
        return b;
      };
      actions.appendChild(mkBtn("Approve", "btn-approve", "approve"));
      actions.appendChild(mkBtn("Reject", "btn-reject", "reject"));
      actions.appendChild(status);
      actions.appendChild(el("span", "muted small", "Appends one decision event. Tensor publishes the verified environment separately."));
      wrap.appendChild(actions);
    }
    body.appendChild(wrap);
  }
  return s;
}

async function renderEnvironmentsPage(seq) {
  const envs = dedupeEnvironments(await api("/api/environments"));
  if (seq !== renderSeq) return;
  document.title = "CAC: Environments";
  main.replaceChildren(buildEnvironmentsSection(envs));
}

async function renderDetail(id, seq) {
  const st = await api("/api/sessions/" + encodeURIComponent(id));
  if (seq !== renderSeq) return;
  document.title = "CAC: " + (st.project || id.slice(0, 8));
  const nodes = [];

  const head = el("div", "detail-head");
  head.appendChild(badge(st.status));
  const labels = [st.project, st.environment, st.provider].filter(Boolean).join(" · ");
  if (labels) head.appendChild(el("span", "trunc", labels));
  const headMeta = el("span", "muted small");
  if (st.created_at) {
    headMeta.appendChild(document.createTextNode("created "));
    headMeta.appendChild(timeEl(st.created_at, false));
    headMeta.appendChild(document.createTextNode(" · "));
  }
  headMeta.appendChild(document.createTextNode("last activity "));
  headMeta.appendChild(timeEl(st.last_activity_at, true));
  headMeta.appendChild(document.createTextNode(" · " + st.event_count + " events"));
  head.appendChild(headMeta);
  const back = el("a", "back-link", "All sessions"); back.href = "/";
  head.appendChild(back);
  nodes.push(head);

  // Waiting on Sean (Phase 4): shown prominently, above everything else;
  // this is the question Tensor is blocked on.
  if (st.waiting) {
    const { s, body } = sectionEl("Waiting for Sean");
    s.classList.add("waiting");
    body.appendChild(el("div", "waiting-q", st.waiting.question));
    const wp = el("p", "muted small");
    wp.appendChild(document.createTextNode("Waiting since "));
    wp.appendChild(timeEl(st.waiting.since, true));
    wp.appendChild(document.createTextNode(". Answer in the Muse or leave a note below."));
    body.appendChild(wp);
    nodes.push(s);
  }

  // Terminal outcome (Phase 4)
  if (st.completion || st.failure) {
    const { s, body } = sectionEl(st.completion ? "Outcome: Completed" : "Outcome: Failed");
    const info = st.completion || st.failure;
    const text = st.completion ? st.completion.summary : st.failure.error;
    body.appendChild(el("div", null, text || "No summary recorded."));
    const op = el("p", "muted small");
    op.appendChild(document.createTextNode(st.completion ? "Completed " : "Failed "));
    op.appendChild(timeEl(info.at, true));
    body.appendChild(op);
    nodes.push(s);
  }

  // Todos
  {
    const doneCount = st.todos.filter((t) => t.status === "done").length;
    const title = st.todos.length ? "Todos (" + doneCount + "/" + st.todos.length + " done)" : "Todos";
    const { s, body } = sectionEl(title);
    if (!st.todos.length) body.appendChild(el("p", "muted", "No todos yet."));
    else {
      const ul = el("ul", "todo-list");
      for (const t of st.todos) {
        const isDone = t.status === "done";
        const isProg = t.status === "in_progress" || t.status === "in-progress";
        const rowCls = isDone ? "todo-item todo-done" : isProg ? "todo-item todo-in-progress" : "todo-item todo-pending";
        const li = el("li", rowCls);
        li.appendChild(el("span", "todo-ind", isDone ? "✓" : isProg ? "•" : "○"));
        li.appendChild(el("span", "badge st-" + (isDone ? "done" : isProg ? "waiting" : "idle"), isDone ? "done" : isProg ? "in progress" : String(t.status || "pending").replace(/_/g, " ")));
        li.appendChild(el("span", "todo-text", t.text));
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }
    nodes.push(s);
  }

  // Messages
  {
    const { s, body } = sectionEl("Messages");
    if (!st.messages.length) body.appendChild(el("p", "muted", "No messages yet."));
    for (const m of st.messages) {
      const d = el("div", "msg");
      d.appendChild(timeEl(m.ts, false, "ts"));
      d.appendChild(el("span", null, m.text));
      body.appendChild(d);
    }
    nodes.push(s);
  }

  // Tool-call timeline
  {
    const { s, body } = sectionEl("Tool calls");
    if (!st.tool_calls.length) body.appendChild(el("p", "muted", "No tool calls yet."));
    for (const c of st.tool_calls) {
      const d = el("div", "call");
      d.appendChild(timeEl(c.started_at, false, "ts"));
      d.appendChild(el("span", "tool", c.tool));
      if (c.target) d.appendChild(el("span", "target", "  " + c.target));
      const metaEl = el("span", "meta");
      if (c.finished_at) {
        const dur = formatDuration(c.duration_ms);
        if (dur) metaEl.appendChild(document.createTextNode("  · " + dur));
        if (c.exit_status !== undefined) {
          metaEl.appendChild(document.createTextNode("  · "));
          const ok = c.exit_status === 0 || c.exit_status === "0" || c.exit_status === "ok";
          metaEl.appendChild(el("span", ok ? "exit-ok" : "exit-fail", "exit " + c.exit_status));
        }
      } else {
        metaEl.appendChild(document.createTextNode("  · "));
        metaEl.appendChild(el("span", "exit-run", "running"));
      }
      d.appendChild(metaEl);
      if (c.error) d.appendChild(el("div", "err small", c.error));
      body.appendChild(d);
    }
    nodes.push(s);
  }

  // Processes
  {
    const { s, body } = sectionEl("Processes");
    if (!st.processes.length) body.appendChild(el("p", "muted", "No background processes."));
    for (const p of st.processes) {
      const d = el("div", "call");
      d.appendChild(el("span", "tool", p.command || "Unknown command"));
      const pm = el("span", "meta", "  · pid " + (p.pid != null ? p.pid : "?") + " · ");
      if (p.exited_at) {
        const stateText = "exited" + (p.exit_code != null ? " (" + p.exit_code + ")" : "");
        const stateCls = p.exit_code === 0 ? "exit-ok" : p.exit_code != null ? "exit-fail" : null;
        pm.appendChild(el("span", stateCls, stateText));
      } else {
        pm.appendChild(el("span", "exit-run", "running"));
      }
      pm.appendChild(document.createTextNode(" · started "));
      pm.appendChild(timeEl(p.started_at, true));
      if (p.exited_at) {
        pm.appendChild(document.createTextNode(" · exited "));
        pm.appendChild(timeEl(p.exited_at, true));
      }
      d.appendChild(pm);
      body.appendChild(d);
    }
    nodes.push(s);
  }

  // Intent notes (the only input in this UI: appends an event, does nothing else)
  {
    const { s, body } = sectionEl("Intent notes for Tensor");
    for (const n of st.intent_notes || []) {
      const d = el("div", "note");
      d.appendChild(timeEl(n.ts, true, "ts muted small"));
      d.appendChild(document.createTextNode("  "));
      d.appendChild(el("span", null, n.text));
      body.appendChild(d);
    }
    const p = el("p", "muted small", "Appends a note to this session's event log for Tensor to read on its next turn.");
    body.appendChild(p);
    const ta = el("textarea");
    ta.placeholder = "Write a note for Tensor";
    const btn = el("button", "btn-primary", "Append note");
    const status = el("span", "muted small", "");
    btn.addEventListener("click", async () => {
      const text = ta.value.trim();
      if (!text) return;
      btn.disabled = true;
      try {
        await api("/api/sessions/" + encodeURIComponent(id) + "/notes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        ta.value = "";
        status.textContent = "Note appended.";
        refresh();
      } catch (e) {
        status.textContent = "Save failed (" + e.message + "). Your text stays in the box. Try again.";
      } finally {
        btn.disabled = false;
      }
    });
    body.appendChild(ta);
    const actions = el("div", "note-actions");
    actions.appendChild(btn);
    actions.appendChild(status);
    body.appendChild(actions);
    nodes.push(s);
  }
  main.replaceChildren(...nodes);
}

let renderSeq = 0;
let renderedRouteKey = "";

async function refresh() {
  const seq = ++renderSeq;
  const route = resolveDashboardRoute(location.pathname) || { page: "sessions", sessionId: null };
  updateNav(route);
  const routeKey = route.page + ":" + (route.sessionId || "");
  if (routeKey !== renderedRouteKey) {
    renderedRouteKey = routeKey;
    main.replaceChildren(el("p", "muted", "Loading..."));
  }
  try {
    if (route.page === "session_detail" && route.sessionId) await renderDetail(route.sessionId, seq);
    else if (route.page === "environments") await renderEnvironmentsPage(seq);
    else if (route.page === "system") await renderSystemPage(seq);
    else await renderSessionsPage(seq);
  } catch (e) {
    if (seq !== renderSeq) return;
    main.replaceChildren(el("p", "err", "Load failed (" + e.message + "). Reload to try again."));
  }
}

function navigate(pathname) {
  if (pathname === location.pathname) return;
  if (typeof history !== "undefined" && typeof history.pushState === "function") {
    history.pushState(null, "", pathname);
    refresh();
  }
}

if (typeof document.addEventListener === "function") {
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (typeof history === "undefined" || typeof history.pushState !== "function") return;
    let node = e.target;
    while (node && (node.tagName || node.tag) !== "A") node = node.parentElement;
    if (!node || typeof node.getAttribute !== "function") return;
    const href = node.getAttribute("href");
    if (!href || href.startsWith("#") || node.target || (typeof node.hasAttribute === "function" && node.hasAttribute("download"))) return;
    let targetUrl;
    try {
      targetUrl = new URL(href, location.href || "http://localhost");
    } catch {
      return;
    }
    if (location.origin && targetUrl.origin !== location.origin) return;
    if (!resolveDashboardRoute(targetUrl.pathname)) return;
    e.preventDefault();
    navigate(targetUrl.pathname);
  });
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("popstate", () => {
    refresh();
  });
}
refresh();
setInterval(refreshRelativeTimes, 60_000);
const es = new EventSource("/api/events");
es.onopen = () => {
  liveEl.className = "live on";
  if (liveTextEl) liveTextEl.textContent = "Live";
};
es.onerror = () => {
  liveEl.className = "live off";
  if (liveTextEl) {
    liveTextEl.textContent = typeof EventSource !== "undefined" && es.readyState === EventSource.CONNECTING ? "Reconnecting..." : "Disconnected";
  }
};
let refreshQueued = false;
es.onmessage = () => {
  if (refreshQueued) return;
  refreshQueued = true;
  setTimeout(() => { refreshQueued = false; refresh(); }, 150);
};
</script>
</body>
</html>
`;
