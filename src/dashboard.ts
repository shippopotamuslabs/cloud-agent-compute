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
import type { Daemon } from "./daemon.js";
import type { McpServer } from "./mcp.js";
import { handleMcpHttpRequest } from "./mcp-http.js";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";
import { verifyPassword } from "./password.js";
import { formatLocalTime, formatRelativeTime, formatTimestamp } from "./dashboard-format.js";
import type { SessionEvent, SessionState } from "./types.js";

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
}

export interface RunningDashboard {
  server: Server;
  port: number;
  close(): Promise<void>;
}

const COOKIE_NAME = "cac_token";
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;

function loginPage(error?: string): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><title>CAC dashboard — log in</title></head>` +
    `<body style="font-family: system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; margin: 0;">` +
    `<form method="post" action="/login" style="display: grid; gap: 0.75rem; min-width: 260px;">` +
    `<h1 style="font-size: 1.1rem; margin: 0;">CAC dashboard</h1>` +
    (error ? `<p role="alert" style="color: #c0392b; margin: 0;">${error}</p>` : "") +
    `<label style="display: grid; gap: 0.25rem;">Password` +
    `<input type="password" name="password" autocomplete="current-password" required autofocus ` +
    `style="padding: 0.5rem; font-size: 1rem;"></label>` +
    `<button type="submit" style="padding: 0.5rem; font-size: 1rem;">Log in</button>` +
    `</form></body></html>`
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

function sessionSummary(s: SessionState): Record<string, unknown> {
  return {
    session_id: s.session_id,
    status: s.status,
    environment: s.environment,
    project: s.project,
    provider: s.provider,
    created_at: s.created_at,
    last_activity_at: s.last_activity_at,
    event_count: s.event_count,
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
        res.end(loginPage("Incorrect password."));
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
        if (hashMode && req.method === "GET" && (path === "/" || path === "/environments" || path.startsWith("/sessions/"))) {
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
      if (!hashMode && url.searchParams.has("token") && (path === "/" || path.startsWith("/sessions/") || path === "/environments")) {
        res.writeHead(302, {
          "set-cookie": `${COOKIE_NAME}=${encodeURIComponent(opts.token!)}; HttpOnly; Secure; Path=/; SameSite=Strict`,
          location: path,
        });
        res.end();
        return;
      }

      try {
        // ---- HTML shell (list + detail + environments are one page; JS routes by path) ----
        if (req.method === "GET" && (path === "/" || path === "/environments" || /^\/sessions\/[^/]+$/.test(path))) {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end(PAGE);
          return;
        }

        // ---- JSON API (read-only folds of the persisted log) ----
        if (req.method === "GET" && path === "/api/sessions") {
          sendJson(res, 200, daemon.listSessionStates().map(sessionSummary));
          return;
        }
        if (req.method === "GET" && path === "/api/environments") {
          sendJson(res, 200, daemon.listEnvironmentStates());
          return;
        }
        const apiEnv = path.match(/^\/api\/environments\/([^/]+)$/);
        if (req.method === "GET" && apiEnv) {
          const state = daemon.getEnvironmentState(decodeURIComponent(apiEnv[1]));
          if (!state) {
            sendJson(res, 404, { error: "unknown environment" });
            return;
          }
          sendJson(res, 200, state);
          return;
        }
        const apiSession = path.match(/^\/api\/sessions\/([^/]+)$/);
        if (req.method === "GET" && apiSession) {
          const state = daemon.getState(decodeURIComponent(apiSession[1]));
          if (!state) {
            sendJson(res, 404, { error: "unknown session" });
            return;
          }
          sendJson(res, 200, state);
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

        // ---- Phase 4: system section data (broker DLQ, read-only) ----
        if (req.method === "GET" && path === "/api/system") {
          const dlq = await daemon.listDlq();
          sendJson(res, 200, { dlq_count: dlq.length, dlq });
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
          let body = "";
          for await (const chunk of req) {
            body += chunk;
            if (body.length > 16_384) {
              sendJson(res, 413, { error: "note body too large" });
              return;
            }
          }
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

        // ---- permitted input #2: environment approval decision ----
        // Appends exactly one env.approved / env.rejected event (via the
        // daemon, verified persisted) and performs no other action.
        const envDecision = path.match(/^\/api\/environments\/([^/]+)\/(approve|reject)$/);
        if (req.method === "POST" && envDecision) {
          const name = decodeURIComponent(envDecision[1]);
          const decision = envDecision[2] === "approve" ? "approved" : "rejected";
          try {
            const ev = await daemon.appendEnvDecision(name, decision as "approved" | "rejected");
            sendJson(res, 201, { ok: true, type: ev.type, environment: name });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            sendJson(res, msg.startsWith("unknown environment") ? 404 : 400, { error: msg });
          }
          return;
        }

        // ---- nothing else exists in this surface ----
        if (path.startsWith("/api/") || path === "/" || path === "/environments" || path.startsWith("/sessions/")) {
          sendJson(res, 405, {
            error:
              "method not allowed: the dashboard is read-only apart from POST /api/sessions/:id/notes, POST /api/environments/:name/(approve|reject), and the hook's POST /api/wake/:id/delivered",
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
<title>CAC — session harness</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0e13; color: #d6dde7; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  header { padding: 12px 16px; border-bottom: 1px solid #232a35; display: flex; gap: 16px; align-items: baseline; }
  header .brand { color: #6ea8fe; font-weight: 700; letter-spacing: .08em; }
  header .sub { color: #8b98a9; font-size: 12px; }
  header .live { margin-left: auto; color: #8b98a9; font-size: 12px; }
  header .live.on { color: #3fb950; }
  main { padding: 16px; max-width: 1100px; margin: 0 auto; }
  a { color: #6ea8fe; text-decoration: none; }
  a:hover { text-decoration: underline; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid #1b222d; vertical-align: top; }
  th { color: #8b98a9; font-weight: 600; font-size: 12px; text-transform: uppercase; letter-spacing: .06em; }
  .badge { display: inline-block; padding: 0 8px; border: 1px solid #2c3644; border-radius: 999px; font-size: 12px; }
  .st-running { color: #3fb950; border-color: #3fb95055; }
  .st-waiting { color: #d29922; border-color: #d2992255; }
  .st-failed { color: #f85149; border-color: #f8514955; }
  .st-done { color: #6ea8fe; }
  .st-idle, .st-stopped { color: #8b98a9; }
  .st-draft { color: #8b98a9; }
  .st-pending_approval { color: #d29922; border-color: #d2992255; }
  .st-approved { color: #3fb950; border-color: #3fb95055; }
  .st-published { color: #6ea8fe; border-color: #6ea8fe55; }
  pre.script { margin: 8px 0; padding: 10px; background: #0b0e13; border: 1px solid #1b222d; border-radius: 6px; white-space: pre-wrap; word-break: break-word; max-height: 320px; overflow: auto; font: inherit; font-size: 12px; }
  .env-actions { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
  .btn-approve { border-color: #3fb95088; }
  .btn-reject { border-color: #f8514988; }
  header nav a { font-size: 12px; }
  .muted { color: #8b98a9; }
  .small { font-size: 12px; }
  section { border: 1px solid #232a35; border-radius: 8px; margin: 0 0 16px; background: #10141b; }
  section > h2 { margin: 0; padding: 10px 14px; font-size: 12px; text-transform: uppercase; letter-spacing: .08em; color: #8b98a9; border-bottom: 1px solid #1b222d; }
  section > .body { padding: 10px 14px; }
  ul { margin: 0; padding-left: 18px; }
  li { margin: 3px 0; }
  .todo-done { color: #8b98a9; text-decoration: line-through; }
  .msg { padding: 6px 0; border-bottom: 1px dashed #1b222d; white-space: pre-wrap; word-break: break-word; }
  .msg:last-child { border-bottom: none; }
  .msg .ts, .call .ts { color: #8b98a9; font-size: 12px; margin-right: 8px; }
  .call { padding: 5px 0; border-bottom: 1px dashed #1b222d; word-break: break-word; }
  .call:last-child { border-bottom: none; }
  .call .tool { color: #d6dde7; font-weight: 600; }
  .call .target { color: #9db4d0; }
  .call .meta { color: #8b98a9; font-size: 12px; }
  .call .err { color: #f85149; }
  .note { padding: 6px 0; border-bottom: 1px dashed #1b222d; white-space: pre-wrap; }
  section.waiting { border-color: #d2992288; }
  section.waiting > h2 { color: #d29922; border-bottom-color: #d2992233; }
  .waiting-q { font-size: 15px; white-space: pre-wrap; word-break: break-word; }
  section.dlq-alert { border-color: #f8514988; }
  section.dlq-alert > h2 { color: #f85149; border-bottom-color: #f8514933; }
  textarea { width: 100%; min-height: 64px; background: #0b0e13; color: #d6dde7; border: 1px solid #2c3644; border-radius: 6px; padding: 8px; font: inherit; }
  button { background: #16202e; color: #d6dde7; border: 1px solid #2c3644; border-radius: 6px; padding: 6px 14px; font: inherit; cursor: pointer; }
  button:hover { border-color: #6ea8fe; }
  .err { color: #f85149; }
</style>
</head>
<body>
<header>
  <span class="brand">CAC</span>
  <span class="sub">cloud coding compute — session harness (read-only)</span>
  <nav><a href="/">sessions</a> · <a href="/environments">environments</a></nav>
  <span class="live" id="live">connecting…</span>
</header>
<main id="main"><p class="muted">loading…</p></main>
<script>
"use strict";
const main = document.getElementById("main");
const liveEl = document.getElementById("live");
${formatLocalTime.toString()}
${formatRelativeTime.toString()}
${formatTimestamp.toString()}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function timeEl(iso, includeRelative, cls) {
  if (!iso) return el("span", cls || "muted", "—");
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
  if (!r.ok) throw new Error(path + " -> " + r.status);
  return r.json();
}
function badge(status) {
  const b = el("span", "badge st-" + status, status);
  return b;
}
function sectionEl(title) {
  const s = el("section");
  s.appendChild(el("h2", null, title));
  const body = el("div", "body");
  s.appendChild(body);
  return { s, body };
}

async function renderList() {
  document.title = "CAC — sessions";
  const sessions = await api("/api/sessions");
  main.replaceChildren();
  const { s, body } = sectionEl("Sessions");
  if (!sessions.length) {
    body.appendChild(el("p", "muted", "No sessions yet."));
  } else {
    const table = el("table");
    const head = el("tr");
    for (const h of ["Status", "Project", "Environment", "Provider", "Last activity", "Events", "Session"]) head.appendChild(el("th", null, h));
    table.appendChild(head);
    for (const sess of sessions) {
      const tr = el("tr");
      const tdStatus = el("td"); tdStatus.appendChild(badge(sess.status)); tr.appendChild(tdStatus);
      tr.appendChild(el("td", null, sess.project || "—"));
      tr.appendChild(el("td", null, sess.environment || "—"));
      tr.appendChild(el("td", null, sess.provider || "—"));
      const tdLast = el("td", "muted small");
      tdLast.appendChild(timeEl(sess.last_activity_at, true, "ts"));
      tr.appendChild(tdLast);
      tr.appendChild(el("td", null, String(sess.event_count)));
      const tdId = el("td");
      const a = el("a", null, sess.session_id.slice(0, 8) + "…");
      a.href = "/sessions/" + encodeURIComponent(sess.session_id);
      tdId.appendChild(a);
      tr.appendChild(tdId);
      table.appendChild(tr);
    }
    body.appendChild(table);
  }
  main.appendChild(s);
  main.appendChild(await environmentsSection());
  main.appendChild(await systemSection());
}

// System section (Phase 4): the broker dead-letter queue, read-only.
// Dead-lettered events are shown as a system warning (design §7) instead
// of vanishing: session, seq, type, attempts, and the last error.
async function systemSection() {
  const sys = await api("/api/system");
  const dlq = sys.dlq || [];
  const { s, body } = sectionEl("System");
  if (!dlq.length) {
    body.appendChild(el("p", "muted", "Broker dead-letter queue is empty. All published events have been persisted."));
    return s;
  }
  s.classList.add("dlq-alert");
  body.appendChild(el("p", "err", dlq.length + " dead-lettered message(s) — these events failed processing repeatedly and are NOT in the persisted log:"));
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

// Environments view (Phase 3): every environment, its folded status, its
// published version, and its current setup script as text. Approve/Reject
// buttons appear ONLY for pending_approval environments; each appends
// exactly one env.approved / env.rejected event and nothing else happens —
// publishing is still Tensor's explicit env.publish call afterwards.
async function environmentsSection() {
  const envs = await api("/api/environments");
  const { s, body } = sectionEl("Environments");
  if (!envs.length) {
    body.appendChild(el("p", "muted", "No environments yet. Tensor creates them with env.setup_start."));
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
    meta.push(env.version > 0 ? "published v" + env.version : "never published");
    if (env.script_revision) meta.push("script rev " + env.script_revision + " of " + env.script_history.length);
    const metaEl = el("span", "meta", "  · " + meta.filter(Boolean).join(" · "));
    const envTs = env.updated_at || env.created_at;
    if (envTs) {
      metaEl.appendChild(document.createTextNode(env.updated_at ? " · updated " : " · created "));
      metaEl.appendChild(timeEl(envTs, true));
    }
    head.appendChild(metaEl);
    wrap.appendChild(head);
    const pre = el("pre", "script", env.current_script != null ? env.current_script : "(no setup script recorded yet)");
    wrap.appendChild(pre);
    if (env.status === "pending_approval") {
      const actions = el("div", "env-actions");
      const status = el("span", "muted small", "");
      const mkBtn = (label, cls, action) => {
        const b = el("button", cls, label);
        b.addEventListener("click", async () => {
          b.disabled = true;
          try {
            await api("/api/environments/" + encodeURIComponent(env.name) + "/" + action, { method: "POST" });
            status.textContent = " " + action + " recorded — one event appended";
            refresh();
          } catch (e) {
            status.textContent = " failed: " + e.message;
            b.disabled = false;
          }
        });
        return b;
      };
      actions.appendChild(mkBtn("Approve", "btn-approve", "approve"));
      actions.appendChild(mkBtn("Reject", "btn-reject", "reject"));
      actions.appendChild(status);
      actions.appendChild(el("span", "muted small", "Approval appends one event; Tensor still has to publish."));
      wrap.appendChild(actions);
    }
    body.appendChild(wrap);
  }
  return s;
}

async function renderEnvironmentsPage() {
  document.title = "CAC — environments";
  main.replaceChildren();
  main.appendChild(await environmentsSection());
}

async function renderDetail(id) {
  const st = await api("/api/sessions/" + encodeURIComponent(id));
  document.title = "CAC — " + (st.project || id.slice(0, 8));
  main.replaceChildren();

  const head = el("p");
  head.appendChild(badge(st.status));
  head.appendChild(el("span", null, "  " + (st.project || "") + " · " + (st.environment || "") + " · " + (st.provider || "") + " · "));
  const headMeta = el("span", "muted small");
  if (st.created_at) {
    headMeta.appendChild(document.createTextNode("created "));
    headMeta.appendChild(timeEl(st.created_at, false));
    headMeta.appendChild(document.createTextNode(" · "));
  }
  headMeta.appendChild(document.createTextNode("last activity "));
  headMeta.appendChild(timeEl(st.last_activity_at, true));
  headMeta.appendChild(document.createTextNode(" · " + st.event_count + " events · "));
  head.appendChild(headMeta);
  const back = el("a", null, "all sessions"); back.href = "/";
  head.appendChild(back);
  main.appendChild(head);

  // Waiting on Sean (Phase 4): shown prominently, above everything else —
  // this is the question Tensor is blocked on.
  if (st.waiting) {
    const { s, body } = sectionEl("⏸ Waiting for Sean");
    s.classList.add("waiting");
    body.appendChild(el("div", "waiting-q", st.waiting.question));
    const wp = el("p", "muted small");
    wp.appendChild(document.createTextNode("waiting since "));
    wp.appendChild(timeEl(st.waiting.since, true));
    wp.appendChild(document.createTextNode(" — answer in the Muse, or leave an intent note below."));
    body.appendChild(wp);
    main.appendChild(s);
  }

  // Terminal outcome (Phase 4)
  if (st.completion || st.failure) {
    const { s, body } = sectionEl(st.completion ? "Outcome — completed" : "Outcome — failed");
    const info = st.completion || st.failure;
    const text = st.completion ? st.completion.summary : st.failure.error;
    body.appendChild(el("div", null, text || "(no summary recorded)"));
    const op = el("p", "muted small");
    op.appendChild(document.createTextNode(st.completion ? "completed " : "failed "));
    op.appendChild(timeEl(info.at, true));
    body.appendChild(op);
    main.appendChild(s);
  }

  // Todos
  {
    const { s, body } = sectionEl("Todos");
    if (!st.todos.length) body.appendChild(el("p", "muted", "No todos set."));
    else {
      const ul = el("ul");
      for (const t of st.todos) {
        const li = el("li", t.status === "done" ? "todo-done" : null);
        li.appendChild(el("span", "badge st-" + (t.status === "done" ? "done" : t.status === "in_progress" ? "waiting" : "idle"), t.status));
        li.appendChild(el("span", null, " " + t.text));
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }
    main.appendChild(s);
  }

  // Messages
  {
    const { s, body } = sectionEl("Messages");
    if (!st.messages.length) body.appendChild(el("p", "muted", "No messages posted."));
    for (const m of st.messages) {
      const d = el("div", "msg");
      d.appendChild(timeEl(m.ts, false, "ts"));
      d.appendChild(el("span", null, m.text));
      body.appendChild(d);
    }
    main.appendChild(s);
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
      const meta = [];
      if (c.finished_at) {
        if (typeof c.duration_ms === "number") meta.push(c.duration_ms + " ms");
        if (c.exit_status !== undefined) meta.push("exit " + c.exit_status);
      } else meta.push("running…");
      d.appendChild(el("span", "meta", "  · " + meta.join(" · ")));
      if (c.error) d.appendChild(el("div", "err small", c.error));
      body.appendChild(d);
    }
    main.appendChild(s);
  }

  // Processes
  {
    const { s, body } = sectionEl("Processes");
    if (!st.processes.length) body.appendChild(el("p", "muted", "No background processes."));
    for (const p of st.processes) {
      const d = el("div", "call");
      d.appendChild(el("span", "tool", p.command || "(no command)"));
      const state = p.exited_at ? "exited" + (p.exit_code != null ? " (" + p.exit_code + ")" : "") : "running";
      const pm = el("span", "meta", "  · pid " + (p.pid != null ? p.pid : "?") + " · " + state + " · started ");
      pm.appendChild(timeEl(p.started_at, true));
      if (p.exited_at) {
        pm.appendChild(document.createTextNode(" · exited "));
        pm.appendChild(timeEl(p.exited_at, true));
      }
      d.appendChild(pm);
      body.appendChild(d);
    }
    main.appendChild(s);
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
    const p = el("p", "muted small", "Leave a note for Tensor. It is appended to this session's event log and nothing else happens — Tensor reads it and decides. This dashboard cannot start, stop, or steer work.");
    body.appendChild(p);
    const ta = el("textarea");
    ta.placeholder = "Note for Tensor…";
    const btn = el("button", null, "Append note");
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
        status.textContent = " note appended";
        refresh();
      } catch (e) {
        status.textContent = " failed: " + e.message;
      } finally {
        btn.disabled = false;
      }
    });
    body.appendChild(ta);
    body.appendChild(btn);
    body.appendChild(status);
    main.appendChild(s);
  }
}

function currentDetailId() {
  const m = location.pathname.match(/^\\/sessions\\/([^/]+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}
async function refresh() {
  try {
    const id = currentDetailId();
    if (id) await renderDetail(id);
    else if (location.pathname === "/environments") await renderEnvironmentsPage();
    else await renderList();
  } catch (e) {
    main.replaceChildren(el("p", "err", "load failed: " + e.message));
  }
}
refresh();
setInterval(refreshRelativeTimes, 60_000);
const es = new EventSource("/api/events");
es.onopen = () => { liveEl.textContent = "● live"; liveEl.className = "live on"; };
es.onerror = () => { liveEl.textContent = "○ disconnected"; liveEl.className = "live"; };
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
