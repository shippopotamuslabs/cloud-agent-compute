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
// Reserved manifest: the outbox manifest filename comes from
// artifact-outbox.ts (OUTBOX_MANIFEST_FILENAME, CAC-100). This
// surface treats that file as an ordinary artifact: it lists,
// downloads, and acks it like any other captured file, and it
// never parses it here.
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

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Daemon } from "./daemon.js";
import type { Principal } from "./principal.js";
import {
  resolveAssertionAuth,
  type TenantAssertionVerifier,
} from "./tenant-assertion.js";
import { AuthThrottle } from "./auth-throttle.js";
import { redactSecrets } from "./script-safety.js";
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
 * backslashes, control marks, and every codepoint above 0x7E
 * stripped to underscores. Node refuses header values outside
 * latin-1, so a Unicode name must sanitize here instead of
 * failing the download. The list route keeps the true filename.
 * An empty or dot-only result falls back to "artifact".
 */
export function contentDispositionForFilename(filename: string): string {
  const base = filename.slice(filename.lastIndexOf("/") + 1);
  const cleaned = [...base]
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return ch === '"' || ch === "\\" || code < 0x20 || code > 0x7e ? "_" : ch;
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
 * Resolve the assertion principal through the shared resolver
 * (tenant-assertion.ts, CAC-96 F1), or answer the refusal and
 * return null. Refusal shapes mirror the /mcp gateway outcomes:
 * assertion_required, assertion_unconfigured,
 * assertion_without_service_credential, assertion_<code>.
 * Security logs carry codes only, never credential values.
 */
async function resolveAssertionPrincipal(
  request: DashboardArtifactsRequest,
): Promise<Principal | null> {
  const resolved = await resolveAssertionAuth({
    req: request.req,
    throttle: request.throttle,
    throttleScope: "artifact-fetch",
    logPrefix: "[cac] artifact-fetch",
    serviceToken: request.serviceToken,
    verifyTenantAssertion: request.verifyTenantAssertion,
    assertionRequired: true,
  });
  if (!resolved.ok) {
    request.sendJson(request.res, 401, { error: resolved.error });
    return null;
  }
  return resolved.principal;
}

/** Handles one artifact route; always answers (the caller claimed the shape). */
export async function handleDashboardArtifacts(request: DashboardArtifactsRequest): Promise<void> {
  const { daemon, req, res, path, sendJson } = request;

  // Auth first (CAC-96 fix round): a wrong-method probe meets the
  // same assertion gate and throttle budget as a real call, so
  // the method check opens no unauthenticated side path. Only
  // the three documented method+path pairs exist past the gate.
  const principal = await resolveAssertionPrincipal(request);
  if (!principal) return;

  const list = path.match(LIST_RE);
  const download = path.match(DOWNLOAD_RE);
  const ack = path.match(ACK_RE);
  const methodOk = list ? req.method === "GET" : ack ? req.method === "POST" : req.method === "GET";
  if (!methodOk) {
    sendJson(res, 405, { error: "method not allowed on this route" });
    return;
  }

  const notFound = (): void => sendJson(res, 404, ARTIFACT_NOT_FOUND_BODY);

  try {
    if (list) {
      const sessionId = decodeSegment(list[1]);
      if (sessionId === null) return notFound();
      // Live sweep (CAC-103): on a live session under the verified
      // assertion's tenant, capture the outbox as of this call
      // before serving custody. The daemon scopes the sweep to
      // principal.tenantId and no-ops for non-live, unknown, and
      // cross-tenant sessions, and a sweep failure serves the
      // custody list already held instead of failing the list.
      await daemon.sweepLiveSessionArtifacts(sessionId, principal);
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
    const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
    process.stderr.write(`[cac] artifact-fetch failed: ${detail}\n`);
    sendJson(res, 500, { error: "artifact request failed" });
  }
}
