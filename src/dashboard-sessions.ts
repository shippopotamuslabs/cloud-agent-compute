// Session GET routes, extracted from the dashboard handler like the
// GitHub installation, MCP token, admin, and environment routes:
// GET /api/sessions (list, ENC-1010), GET /api/sessions/:id,
// GET /api/sessions/:id/events, and GET /api/sessions/:id/working-diff
// (ENC-1066). Pure facet/filter/sort computation lives in
// dashboard-format.ts; this handler is dispatch plus validation.
// The dashboard handler dispatches here with one call and falls
// through when this handler returns false.

import type { Daemon } from "./daemon.js";
import type { Principal } from "./principal.js";
import { SessionWorkingDiffError, type SessionWorkingDiffErrorCode } from "./working-diff.js";
import {
  SESSION_STATUS_CATEGORIES,
  countSessionRowTitles,
  deriveSessionFacets,
  filterSessions,
  isArchivableSession,
  parsePagingParams,
  sortSessions,
  type SessionSummaryPayload,
} from "./dashboard-format.js";
import type { DashboardHandlerRequest } from "./dashboard-handler-types.js";
import type { SessionState } from "./types.js";

function workingDiffHttpStatus(code: SessionWorkingDiffErrorCode): number {
  switch (code) {
    case "unknown_session":
      return 404;
    case "workspace_unavailable":
    case "no_baseline":
      return 409;
    case "git_failed":
      return 500;
    default: {
      const exhaustive: never = code;
      return exhaustive;
    }
  }
}

export type { DashboardParseJsonObject, DashboardReadRequestBody, DashboardSendJson } from "./dashboard-handler-types.js";
export type DashboardSessionsRequest = DashboardHandlerRequest;

function sessionSummary(s: SessionState, daemon: Daemon, principal: Principal): SessionSummaryPayload {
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
    // Observed workspace branch (CAC-107); null when unknown.
    branch: s.branch ?? null,
    created_at: s.created_at,
    last_activity_at: s.last_activity_at,
    event_count: s.event_count,
    waiting_question: s.waiting ? s.waiting.question : null,
    todo_progress: { done: doneTodos, total: s.todos.length },
    last_error: s.failure ? s.failure.error : null,
    completion_summary: s.completion ? s.completion.summary : null,
  };
}

export function decodeSessionId(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function splitCsvParam(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/** Returns true when the request was a session GET route and was handled. */
export async function handleDashboardSessions(request: DashboardSessionsRequest): Promise<boolean> {
  const { daemon, principal, req, res, path, url, sendJson } = request;

  const workingDiff = path.match(/^\/api\/sessions\/([^/]+)\/working-diff$/);
  if (req.method === "GET" && workingDiff) {
    const sessionId = decodeSessionId(workingDiff[1]);
    if (sessionId === null) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    try {
      const diff = await daemon.getSessionWorkingDiff(sessionId, principal);
      sendJson(res, 200, diff);
    } catch (err) {
      if (err instanceof SessionWorkingDiffError) {
        sendJson(res, workingDiffHttpStatus(err.code), { error: err.message });
        return true;
      }
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] working-diff failed (session ${sessionId}): ${msg}\n`);
      sendJson(res, 500, { error: "git diff failed" });
    }
    return true;
  }

  const apiSessionEvents = path.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if (req.method === "GET" && apiSessionEvents) {
    const sessionId = decodeSessionId(apiSessionEvents[1]);
    if (sessionId === null) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    const events = daemon.getSessionEvents(sessionId, principal);
    if (!events) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    sendJson(res, 200, {
      session_id: sessionId,
      events: events.map((e) => ({ seq: e.seq, type: e.type, ts: e.ts, payload: e.payload })),
    });
    return true;
  }

  const apiSession = path.match(/^\/api\/sessions\/([^/]+)$/);
  if (req.method === "GET" && apiSession) {
    const sessionId = decodeSessionId(apiSession[1]);
    if (sessionId === null) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    const state = daemon.getState(sessionId, principal);
    if (!state) {
      sendJson(res, 404, { error: "unknown session" });
      return true;
    }
    sendJson(res, 200, { ...state, live: daemon.isSessionLive(sessionId, principal) });
    return true;
  }

  if (req.method !== "GET" || path !== "/api/sessions") return false;

  // ENC-1010 opt-in paging: no recognized paging/filter param
  // answers the legacy bare array in creation order, unchanged
  // for the hook, sidebar tree, QuickJump, and external clients.
  // Any recognized param (limit, offset, status, environment,
  // kind, archived, q, sort) switches to the paged envelope.
  const pagedParams = ["limit", "offset", "status", "environment", "kind", "archived", "q", "sort"];
  const paged = pagedParams.some((name) => url.searchParams.has(name));
  const summaries = daemon.listSessionStates(principal).map((s) => sessionSummary(s, daemon, principal));
  if (!paged) {
    sendJson(res, 200, summaries);
    return true;
  }
  const paging = parsePagingParams(url);
  if ("error" in paging) {
    sendJson(res, 400, { error: paging.error });
    return true;
  }
  const { limit, offset } = paging;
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
      return true;
    }
  }
  const kindRaw = url.searchParams.get("kind");
  const kind = kindRaw === null ? "all" : kindRaw;
  if (kind !== "run" && kind !== "setup" && kind !== "all") {
    sendJson(res, 400, { error: "kind must be run, setup, or all" });
    return true;
  }
  const archivedRaw = url.searchParams.get("archived");
  const archived = archivedRaw === null ? "exclude" : archivedRaw;
  if (archived !== "include" && archived !== "exclude") {
    sendJson(res, 400, { error: "archived must be include or exclude" });
    return true;
  }
  const sortRaw = url.searchParams.get("sort");
  const sort = sortRaw === null ? "activity-desc" : sortRaw;
  if (sort !== "activity-desc" && sort !== "activity-asc" && sort !== "project-asc" && sort !== "project-desc") {
    sendJson(res, 400, { error: "sort must be activity-desc, activity-asc, project-asc, or project-desc" });
    return true;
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
  const facets = deriveSessionFacets(summaries);
  let runningTotal = 0;
  let archivableTotal = 0;
  for (const summary of summaries) {
    if (summary.status === "running") runningTotal += 1;
    if (isArchivableSession(summary)) archivableTotal += 1;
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
    // Duplicate row-title counts over the full filtered set, so a
    // duplicate sitting on an unloaded page still disambiguates.
    duplicate_title_counts: Object.fromEntries(countSessionRowTitles(sorted)),
    total: sorted.length,
    limit,
    offset,
    session_total: summaries.length,
    running_total: runningTotal,
    archivable_total: archivableTotal,
    facets,
  });
  return true;
}
