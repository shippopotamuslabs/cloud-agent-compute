// Session pull-request routes (ENC-1069): tenant-scoped GitHub PR
// listing and detail for one session. Auth is the Management API
// Firebase gate already applied by the dashboard handler. Tenant
// comes from the verified principal; a tenantId query parameter is
// ignored.

import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";
import { decodeSessionId } from "./dashboard-sessions.js";
import {
  SessionPullRequestError,
  parsePullRequestNumber,
  type SessionPullRequestErrorCode,
} from "./github-prs.js";

export function sessionPullRequestHttpStatus(code: SessionPullRequestErrorCode): number {
  switch (code) {
    case "unknown_session":
    case "unknown_pull_request":
      return 404;
    case "no_repository":
    case "no_installation":
    case "minting_unconfigured":
    case "no_head_branch":
      return 409;
    case "github_failed":
      return 500;
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}

export function sendSessionPullRequestError(
  request: DashboardHandlerRequest,
  err: unknown,
  sessionId: string,
): void {
  const { res, sendJson } = request;
  if (err instanceof SessionPullRequestError) {
    sendJson(res, sessionPullRequestHttpStatus(err.code), { error: err.message });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[cac] session pull-request request failed (session ${sessionId}): ${msg}\n`);
  sendJson(res, 500, { error: "github request failed" });
}

/** Returns true when the request was a session pull-request route and was handled. */
export async function handleDashboardSessionPullRequests(request: DashboardHandlerRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, sendJson } = request;

  const list = path.match(/^\/api\/sessions\/([^/]+)\/pull-requests$/);
  if (req.method === "GET" && list) {
    const sessionId = decodeSessionId(list[1]);
    if (sessionId === null) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    try {
      sendJson(res, 200, await daemon.listSessionPullRequests(sessionId, principal));
    } catch (err) {
      sendSessionPullRequestError(request, err, sessionId);
    }
    return true;
  }

  const detail = path.match(/^\/api\/sessions\/([^/]+)\/pull-requests\/([^/]+)$/);
  if (req.method === "GET" && detail) {
    const sessionId = decodeSessionId(detail[1]);
    const number = parsePullRequestNumber(detail[2]);
    if (sessionId === null) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    if (number === null) {
      sendJson(res, 404, { error: "unknown pull request" });
      return true;
    }
    try {
      sendJson(res, 200, await daemon.getSessionPullRequest(sessionId, number, principal));
    } catch (err) {
      sendSessionPullRequestError(request, err, sessionId);
    }
    return true;
  }

  return false;
}
