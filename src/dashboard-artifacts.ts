// Artifact fetch routes (CAC-96): list, download, and ack for
// artifacts the daemon captured from a session outbox into
// per-tenant custody (CAC-95).
//
//   GET  /api/sessions/:sessionId/artifacts
//   GET  /api/sessions/:sessionId/artifacts/:artifactId
//   POST /api/sessions/:sessionId/artifacts/:artifactId/ack
//
// Credential domain: the gateway tenant assertion (ENC-1031),
// transported by the legacy MCP service credential, exactly as
// the /mcp gateway path verifies it (mcp-http.ts). The tenant
// comes from the verified assertion only; no dashboard cookie,
// Firebase sign-in, dashboard password, or wake credential opens
// these routes, and an operator account gets no special
// behaviour here. Missing, forged, or expired assertions fail
// closed before any artifact data moves. Checked before the
// dashboard gate like the wake and vault domains, so the
// dashboard credential never enters this surface at all.
//
// Purge semantics: the event log is append-only. An ack does
// not delete or rewrite custody events. It ends daemon custody:
// the artifact leaves the list, download answers the shared
// not-found body, and the fold drops it from session state.
//
// Not-found discipline: unknown session, unknown artifact,
// another tenant's session or artifact, an acked artifact, and
// incomplete or invalid custody all answer the one constant
// body below, byte-identical, so these routes never confirm
// whether an id exists under another tenant.

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Daemon } from "./daemon.js";
import { tenantPrincipal, type Principal } from "./principal.js";
import {
  CAC_ASSERTION_HEADER_NAME,
  type TenantAssertionVerifier,
} from "./tenant-assertion.js";
import { AuthThrottle, clientKey, sleep } from "./auth-throttle.js";
import type { DashboardSendJson } from "./dashboard-handler-types.js";

/** The one not-found body for every artifact lookup failure (CAC-96). */
export const ARTIFACT_NOT_FOUND_BODY = { error: "not found" } as const;

const LIST_RE = /^\/api\/sessions\/([^/]+)\/artifacts$/;
const DOWNLOAD_RE = /^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)$/;
const ACK_RE = /^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)\/ack$/;

/** True when the path has one of the three artifact shapes (any method). */
export function isArtifactRoute(path: string): boolean {
  return LIST_RE.test(path) || DOWNLOAD_RE.test(path) || ACK_RE.test(path);
}

/**
 * The presented assertion, or null when the header is absent.
 * Presence follows the header key alone, mirroring mcp-http.ts:
 * a present-but-empty value still counts as presented and fails
 * closed in the verifier.
 */
function presentedAssertion(req: IncomingMessage): string | null {
  if (!Object.prototype.hasOwnProperty.call(req.headers, CAC_ASSERTION_HEADER_NAME)) {
    return null;
  }
  const raw = req.headers[CAC_ASSERTION_HEADER_NAME];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : "";
}

function bearerMatches(req: IncomingMessage, expected: string | null): boolean {
  if (!expected) return false;
  const header = req.headers.authorization ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length);
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Safe download mime: a bare type/subtype token pair passes
 * through; anything else (parameters, whitespace, control marks)
 * falls back to octet-stream, so custody data can never smuggle
 * header breaks into the response.
 */
export function sanitizeDownloadMime(mime: string): string {
  return /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(mime)
    ? mime
    : "application/octet-stream";
}

/**
 * Content-Disposition for one download: the custody filename's
 * basename (the outbox may nest it), double-quoted, with quotes,
 * backslashes, CR, LF, and control marks stripped to underscores.
 * An empty or dot-only result falls back to "artifact".
 */
export function contentDispositionForFilename(filename: string): string {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const cleaned = [...base]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return ch === '"' || ch === "\\" || code < 0x20 || code === 0x7f ? "_" : ch;
    })
    .join("");
  const safe = cleaned === "" || cleaned === "." || cleaned === ".." ? "artifact" : cleaned;
  return `attachment; filename="${safe}"`;
}

export interface DashboardArtifactsRequest {
  daemon: Daemon;
  req: IncomingMessage;
  res: ServerResponse;
  path: string;
  sendJson: DashboardSendJson;
  /** Gateway assertion verifier; undefined when no keyring is configured (fail closed). */
  verifyTenantAssertion?: TenantAssertionVerifier;
  /** Legacy MCP service credential transporting the assertion; null when unconfigured. */
  serviceToken: string | null;
  throttle: AuthThrottle;
}

/**
 * Resolve the assertion principal, or answer the refusal and
 * return null. Refusal shapes mirror the /mcp gateway outcomes
 * (mcp-http.ts): assertion_required, assertion_unconfigured,
 * assertion_without_service_credential, assertion_<code>.
 * Security logs carry codes only, never credential values.
 */
async function resolveAssertionPrincipal(
  request: DashboardArtifactsRequest,
): Promise<Principal | null> {
  const { req, res, sendJson, throttle } = request;
  const refuse = async (code: string, logLine: string): Promise<null> => {
    process.stderr.write(logLine);
    await sleep(throttle.recordFailure(clientKey(req, "artifact-fetch")));
    sendJson(res, 401, { error: code });
    return null;
  };

  const assertion = presentedAssertion(req);
  if (assertion === null) {
    return refuse(
      "assertion_required",
      "[cac] artifact-fetch security: assertion_required (tenant assertion absent)\n",
    );
  }
  if (!bearerMatches(req, request.serviceToken)) {
    return refuse(
      "assertion_without_service_credential",
      "[cac] artifact-fetch security: assertion_without_service_credential (tenant assertion presented, service credential invalid or absent)\n",
    );
  }
  if (!request.verifyTenantAssertion) {
    return refuse(
      "assertion_unconfigured",
      "[cac] artifact-fetch security: assertion_unconfigured (tenant assertion presented, no assertion secret configured)\n",
    );
  }
  const verified = request.verifyTenantAssertion(assertion);
  if (!verified.ok) {
    return refuse(
      `assertion_${verified.code}`,
      `[cac] artifact-fetch security: assertion_${verified.code} (gateway tenant assertion refused)\n`,
    );
  }
  throttle.recordSuccess(clientKey(req, "artifact-fetch"));
  return tenantPrincipal(verified.tenantUid);
}

/** Handles one artifact route; always answers (the caller claimed the shape). */
export async function handleDashboardArtifacts(request: DashboardArtifactsRequest): Promise<void> {
  const { daemon, req, res, path, sendJson } = request;

  // Method gate first, mirroring the vault domain: only the
  // three documented method+path pairs exist on this surface.
  const list = path.match(LIST_RE);
  const download = path.match(DOWNLOAD_RE);
  const ack = path.match(ACK_RE);
  const methodOk = list ? req.method === "GET" : ack ? req.method === "POST" : req.method === "GET";
  if (!methodOk) {
    sendJson(res, 405, { error: "method not allowed on this route" });
    return;
  }

  const principal = await resolveAssertionPrincipal(request);
  if (!principal) return;

  const notFound = (): void => sendJson(res, 404, ARTIFACT_NOT_FOUND_BODY);

  try {
    if (list) {
      const sessionId = decodeSegment(list[1]);
      if (sessionId === null) return notFound();
      const artifacts = daemon.listSessionArtifacts(sessionId, principal);
      if (!artifacts) return notFound();
      sendJson(res, 200, { session_id: sessionId, artifacts });
      return;
    }

    if (download) {
      const sessionId = decodeSegment(download[1]);
      const artifactId = decodeSegment(download[2]);
      if (sessionId === null || artifactId === null) return notFound();
      const hit = daemon.getSessionArtifactDownload(sessionId, artifactId, principal);
      if (!hit) return notFound();
      res.writeHead(200, {
        "content-type": sanitizeDownloadMime(hit.mime),
        "content-length": hit.content.length,
        "content-disposition": contentDispositionForFilename(hit.filename),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(hit.content);
      return;
    }

    // ack is the one mutating route here (owner-directed in the
    // CAC-84 epic). The daemon appends session.artifact_acked
    // and verifies it persisted before this responds.
    const sessionId = decodeSegment(ack![1]);
    const artifactId = decodeSegment(ack![2]);
    if (sessionId === null || artifactId === null) return notFound();
    const ev = await daemon.ackSessionArtifact(sessionId, artifactId, principal);
    if (!ev) return notFound();
    sendJson(res, 201, {
      ok: true,
      session_id: sessionId,
      artifact_id: artifactId,
      seq: ev.seq,
      type: ev.type,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[cac] artifact-fetch failed: ${msg}\n`);
    sendJson(res, 500, { error: "artifact request failed" });
  }
}
