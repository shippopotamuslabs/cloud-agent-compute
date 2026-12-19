// Google sign-in routes for the dashboard (ENC-1045): the
// unauthenticated start and callback of the server-side OIDC flow.
// Extracted from dashboard.ts like the other route groups, with its
// own pre-gate request shape: these routes run before any principal
// exists, so the handler takes the flow plus the session-binding
// plumbing the dashboard supplies, and nothing else.
//
// Behavior contract (pinned by test/google-oidc.test.ts):
// - start mints a transaction, sets the transient transaction cookie
//   (HttpOnly, Secure, SameSite=Lax, path-scoped to the flow, Max-Age
//   from the flow's own transaction TTL), and redirects to Google.
//   A full transaction store refuses with 503 after the auth
//   throttle's failure delay.
// - callback completes the flow and binds the resulting principal to
//   the standard dashboard session cookie, landing on "/". Every
//   failure renders the login page with the one generic sign-in
//   error; the flow's reason goes to the daemon log only.
// - an unconfigured flow 404s both routes.

import type { IncomingMessage, ServerResponse } from "node:http";
import { clientKey, sleep, type AuthThrottle } from "./auth-throttle.js";
import { cookieValue } from "./cookies.js";
import { buildLoginPage, loginContentSecurityPolicy } from "./dashboard-client.js";
import type { FirebaseWebConfig } from "./firebase-web-config.js";
import { GoogleOidcError, type GoogleOidcFlowLike } from "./google-oidc.js";
import type { Principal } from "./principal.js";

/** Transient cookie binding a callback to the browser that began the flow. */
export const OIDC_TX_COOKIE_NAME = "cac_oidc_tx";

export interface GoogleOidcHandlerDeps {
  /** The OIDC flow; undefined leaves both routes at 404. */
  flow?: GoogleOidcFlowLike;
  throttle: AuthThrottle;
  /** Bind a principal to a new dashboard login session; returns the session id. */
  bindLoginSession: (principal: Principal) => string;
  /** The session Set-Cookie header value for a session id. */
  sessionCookieHeader: (sid: string) => string;
  /**
   * Firebase web app config for the login page rendered on a failed
   * callback; matches the config the dashboard passes on its own
   * login routes so an overridden project id never falls back to
   * the registered defaults on this page.
   */
  firebaseWebConfig?: FirebaseWebConfig;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

/**
 * Dispatch the two OIDC routes. Returns true when the request was
 * one of them (whatever the outcome), false when the caller should
 * keep routing.
 */
export async function handleDashboardGoogleOidc(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: GoogleOidcHandlerDeps,
): Promise<boolean> {
  const path = url.pathname;
  const isStart = path === "/auth/google/start" && req.method === "GET";
  const isCallback = path === "/auth/google/callback" && req.method === "GET";
  if (!isStart && !isCallback) return false;
  if (!deps.flow) {
    sendJson(res, 404, { error: "not found" });
    return true;
  }

  if (isStart) {
    let begun: ReturnType<GoogleOidcFlowLike["begin"]>;
    try {
      begun = deps.flow.begin();
    } catch (err) {
      // The one expected refusal is the bounded transaction store;
      // anything else is a flow bug and stays a 500-shaped refusal
      // through the same throttled path, never a stack on the page.
      await sleep(deps.throttle.recordFailure(clientKey(req, "google-oidc")));
      const reason = err instanceof GoogleOidcError ? err.reason : "begin-failed";
      process.stderr.write(`[cac] dashboard google sign-in start refused (${reason})\n`);
      sendJson(res, 503, { error: "sign-in temporarily unavailable" });
      return true;
    }
    res.writeHead(302, {
      "cache-control": "no-store",
      "set-cookie": `${OIDC_TX_COOKIE_NAME}=${begun.transactionId}; HttpOnly; Secure; Path=/auth/google; SameSite=Lax; Max-Age=${Math.floor(begun.transactionTtlMs / 1000)}`,
      location: begun.location,
    });
    res.end();
    return true;
  }

  const clearTxCookie = `${OIDC_TX_COOKIE_NAME}=; HttpOnly; Secure; Path=/auth/google; SameSite=Lax; Max-Age=0`;
  try {
    const principal = await deps.flow.complete({
      code: url.searchParams.get("code") ?? undefined,
      state: url.searchParams.get("state") ?? undefined,
      transactionId: cookieValue(req, OIDC_TX_COOKIE_NAME) ?? undefined,
    });
    deps.throttle.recordSuccess(clientKey(req, "google-oidc"));
    const sid = deps.bindLoginSession(principal);
    res.writeHead(302, {
      "cache-control": "no-store",
      "set-cookie": [deps.sessionCookieHeader(sid), clearTxCookie],
      location: "/",
    });
    res.end();
    return true;
  } catch (err) {
    await sleep(deps.throttle.recordFailure(clientKey(req, "google-oidc")));
    const reason = err instanceof GoogleOidcError ? err.reason : "exchange-failed";
    process.stderr.write(`[cac] dashboard google sign-in refused (${reason})\n`);
    res.writeHead(401, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "set-cookie": clearTxCookie,
      "content-security-policy": loginContentSecurityPolicy(deps.firebaseWebConfig),
    });
    res.end(
      buildLoginPage({
        error: "Google sign-in did not finish. Try again, or use the dashboard password.",
        firebaseWebConfig: deps.firebaseWebConfig,
      }),
    );
    return true;
  }
}
