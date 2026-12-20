// Sprites provider: client for the Fly.io Sprites REST API
// (https://api.sprites.dev), using the LIVE-VERIFIED shapes recorded in
// ~/workspace/custom-connectors/custom.sprites/CONNECTOR.md (verified end
// to end on 2026-12-05 through the connector's sprites_api.py helper):
//
//   POST   /v1/sprites                  create, JSON body {"name": "<name>"}
//                                       (PUT /v1/sprites/{name} returns
//                                       404 "sprite not found" — the product
//                                       page shows that shape, it is wrong)
//   GET    /v1/sprites                  list: {sprites: [...], org: {...}}
//   POST   /v1/sprites/{name}/exec      JSON body {"argv": ["bash", "-c",
//                                       <command>], "timeout_ms": <ms>,
//                                       "output_encoding": "base64"}
//                                       (the Sprites 2 OpenAPI shape).
//                                       Response is an NDJSON event
//                                       stream — see parseSpritesExecEvents.
//   DELETE /v1/sprites/{name}           destroy, expects 204.
//
// EXEC TIMEOUT (ENC-1126): exec originally used the Sprites 1 shape
// (repeated `cmd` query params, empty body, framed octet-stream
// response). That shape has no timeout field — the Sprites 1 spec
// (default version 2026-01-09) lists only cmd/path/stdin/env/dir — so
// the daemon's client-side abort timer was the only limit and
// multi-minute attached execs (the bootstrap) ran fine. The Sprites 2
// API kills every command after 30 seconds unless the request sets
// `timeout_ms` (ExecRequest: default 30000, max 600000, a kill ends
// the stream with an `exec_timeout` error), and the legacy shape
// silently inherits that default: the first Sprites 2 publish died
// mid-bootstrap at exactly 30s. Fly's own sprites-js SDK confirms the
// framed HTTP shape carries no server timeout knob (its execFileHTTP
// timeout is a client-side AbortSignal only). So exec sends the
// documented Sprites 2 JSON shape and forwards the caller's timeout,
// clamped to the API maximum; the client-side timer keeps the
// caller's value, so daemon timers stay the authority past the cap.
//
// SPRITES 2 ONLY (ENC-1123): every request carries the
// `Sprites-Api-Version: 2026-12-01` header, and sprite creation reads
// the returned generation (`backend`) back and refuses anything but
// `sprites_2`. The generation itself is chosen by the Fly
// organization setting, never by an API parameter: the Sprites 2
// OpenAPI's CreateSpriteRequest carries no generation field, and the
// Sprites 2 overview states an organization that already uses Sprites
// creates new Sprites on Sprites 1 until an admin turns on Sprites 2
// in its settings. So an un-flipped organization is a misconfiguration
// this provider fails closed on, with the one-time fix named in the
// error. The exec wire shape is the Sprites 2 OpenAPI shape
// (ENC-1126, above); its first live run is the publish that follows
// that change, per the repo's mock-tested-only rule. Bootstrap files are
// delivered through exec, never the fs/write API: on Sprites 2 the
// file API writes files that belong to root, so a mode-0700 bootstrap
// delivered that way is unreadable by the exec user (ENC-1125).
//
// Auth: `Authorization: Bearer <token>` where the token comes from
// SPRITES_TOKEN or CAC_SPRITES_TOKEN.
//
// ACTIVATION GATE: this provider reports itself unavailable unless a token
// is present in the environment. It never creates an account and, without
// a token, never makes a network call. The provider's shapes are verified
// live via the connector helper; the daemon itself is mock-tested only
// (see test/sprites.test.ts) until a token is wired in at deploy time.
// CAC_SPRITES_API_URL overrides the base URL (used by the mock-server test).

import { readFileSync } from "node:fs";
import { deliverFileViaExec, type ExecChannel } from "../channel.js";
import type { ExecResult } from "../types.js";
import type {
  BootstrapFile,
  CheckpointSource,
  ComputeProvider,
  CreateCheckpointOpts,
  OrphanVerifyVm,
  ProviderSession,
  ProviderVmRef,
  SessionSpec,
} from "./index.js";
import { normalizeBootstrapMode, ProviderFatalError } from "./index.js";
import {
  legacyTenantSegment as sharedLegacyTenantSegment,
  providerVmNameFor,
  tenantNameSegment,
} from "./tenant-name.js";

export { legacyTenantSegment, tenantNameSegment } from "./tenant-name.js";

export interface SpritesOptions {
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
  onApiResult?: (info: { outcome: "ok" | "http_error" | "network_error"; status?: number }) => void;
  /** Reports name-matching verification sprites with no recorded tenancy proof. Defaults to stderr. */
  warn?: (msg: string) => void;
}

export interface SpriteInfo {
  id?: string;
  name: string;
  status?: string;
  url?: string;
  organization?: string;
  /** Generation the sprite runs on: "sprites_1", "sprites_2", or null when the API names none yet. */
  backend?: string | null;
}

export interface SpriteList {
  sprites: SpriteInfo[];
  org: Record<string, unknown> | null;
}

// Fly Sprites 2 API version; sent on every Sprites request (ENC-1123).
// Exported so every caller (the doctor check included) shares this one
// definition site.
export const SPRITES_API_VERSION = "2026-12-01";

/**
 * A Sprites generation failure (ENC-1123): the organization created or
 * holds a sprite on a generation other than Sprites 2. The daemon
 * treats this error as fatal for the operation, never as a fallback
 * signal, because the fix is a one-time organization setting and every
 * silent retry would land in the same place.
 */
export class SpritesGenerationError extends ProviderFatalError {
  constructor(message: string) {
    super(message);
    this.name = "SpritesGenerationError";
  }
}

/** A failed Sprites HTTP call with its status and raw body carried
 * structurally, so callers branch on the status instead of matching
 * formatted message text (ENC-1123 review). */
export class SpritesHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    op: string,
  ) {
    const detail = httpErrorDetail(body);
    super(
      `sprites: ${op} failed: HTTP ${status}${detail ? `: ${detail}` : `: ${body.slice(0, 300)}`}`,
    );
    this.name = "SpritesHttpError";
  }
}

export function isSpritesGenerationError(err: unknown): boolean {
  return err instanceof SpritesGenerationError;
}

/** Build a generation error: the observed fact, then the one-time fix. */
function generationError(fact: string): SpritesGenerationError {
  return new SpritesGenerationError(
    `sprites: ${fact}. CAC runs on Sprites 2 only. Turn on Sprites 2 for the organization in the Fly.io dashboard (organization Settings, Sprites, Turn on Sprites 2), then retry.`,
  );
}

const SPRITES_2_BACKEND = "sprites_2";
const REPUBLISH_SUFFIX = "After the organization switch, re-publish the environment so its checkpoint source is created on Sprites 2";

/** How a non-Sprites 2 backend reads in an error message. */
function backendDescription(backend: string | null | undefined): string {
  return backend === "sprites_1"
    ? "Sprites 1"
    : `an unreported generation (backend: ${backend ?? "missing"})`;
}

/**
 * The single Sprites 2 generation gate (ENC-1123): returns when the
 * sprite is on Sprites 2, throws a SpritesGenerationError otherwise.
 * Every create and restore path decides through here, so the backend
 * value and the refusal shape live in exactly one place. `subject`
 * names the sprite and its role; `extra` carries caller context.
 */
function generationGate(info: SpriteInfo, subject: string, extra = ""): void {
  if (info.backend === SPRITES_2_BACKEND) return;
  throw generationError(`${subject} is on ${backendDescription(info.backend)}${extra}`);
}

/**
 * Parse a sprite object from a create/get response. Fields are read at
 * the top level first, then inside a `data` repeat (the Sprites 2
 * OpenAPI describes the response object as repeated under `data` for
 * clients that read it there).
 */
function spriteInfoFrom(j: unknown, fallbackName: string): SpriteInfo {
  if (!j || typeof j !== "object" || Array.isArray(j)) {
    // A null or non-object body names no generation; the caller's
    // generation gate decides on that (backend: null) instead of a
    // TypeError escaping the provider boundary.
    return { name: fallbackName, backend: null };
  }
  const rec = j as Record<string, unknown>;
  const data = rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
    ? (rec.data as Record<string, unknown>)
    : null;
  const pick = (key: string): unknown => (rec[key] !== undefined ? rec[key] : data?.[key]);
  const str = (key: string): string | undefined => {
    const v = pick(key);
    return typeof v === "string" ? v : undefined;
  };
  const backendRaw = pick("backend");
  return {
    id: str("id"),
    name: str("name") ?? fallbackName,
    status: str("status"),
    url: str("url"),
    organization: str("organization"),
    backend: typeof backendRaw === "string" ? backendRaw : null,
  };
}

function errorDetailFromValue(value: unknown): string {
  if (typeof value === "string" && value) return value;
  if (value && typeof value === "object") {
    const e = value as Record<string, unknown>;
    const code = typeof e.code === "string" ? e.code : "";
    const message = typeof e.message === "string" ? e.message : typeof e.error === "string" ? e.error : "";
    const detail = [code, message].filter(Boolean).join(": ");
    if (detail) return detail;
  }
  return "";
}

/** Detail for an NDJSON error event, or null when the event is not an error. */
function ndjsonErrorDetail(event: unknown): string | null {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  const e = event as Record<string, unknown>;
  if (e.type === "error") {
    return errorDetailFromValue(e.error) || errorDetailFromValue(e) || "unknown error";
  }
  // Top-level {code, error} error shape (create-by-name).
  if ("error" in e && e.error !== undefined && e.error !== null) {
    if (typeof e.code === "string" || typeof e.error === "string" || (e.error !== null && typeof e.error === "object")) {
      return errorDetailFromValue(e.error) || errorDetailFromValue(e) || "unknown error";
    }
  }
  return null;
}

function httpErrorDetail(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    return errorDetailFromValue(j.error) || errorDetailFromValue(j);
  } catch {
    return "";
  }
}

function parseNdjsonEvents(text: string, op: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`sprites: ${op} failed: invalid NDJSON line: ${trimmed.slice(0, 300)}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`sprites: ${op} failed: unexpected NDJSON event: ${trimmed.slice(0, 300)}`);
    }
    events.push(parsed as Record<string, unknown>);
  }
  return events;
}

function assertNoNdjsonError(events: Record<string, unknown>[], op: string): void {
  for (const event of events) {
    const detail = ndjsonErrorDetail(event);
    if (detail !== null) {
      throw new Error(`sprites: ${op} failed: ${detail}`);
    }
  }
}

/** Throw the shared non-2xx error for `op`, surfacing the API error detail when present. */
function assertHttpOk(res: { status: number; text: string }, op: string): void {
  if (res.status >= 200 && res.status < 300) return;
  throw new SpritesHttpError(res.status, res.text, op);
}

/**
 * Checkpoint-create result. Accepted shapes, in order: the documented
 * final info event carrying `ID: <id>` in `data`, then a final event
 * carrying `checkpoint_id` or `id`. Anything else fails loudly.
 */
function parseCreateCheckpointResult(events: Record<string, unknown>[], op: string): string {
  assertNoNdjsonError(events, op);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (typeof e.data === "string") {
      const m = /^ID:\s*(\S.*)$/.exec(e.data.trim());
      if (m && m[1].trim()) return m[1].trim();
    }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    for (const key of ["checkpoint_id", "id"]) {
      const value = e[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  throw new Error(`sprites: ${op} failed: missing final checkpoint ID`);
}

/**
 * Fork result: the forked sprite name. Accepted shapes, in order: the
 * documented final `{type: "fork", sprite_name}` event, then a fork
 * event carrying `sprite: {name}`. Anything else fails loudly.
 */
function parseForkResult(events: Record<string, unknown>[], op: string): string {
  assertNoNdjsonError(events, op);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== "fork") continue;
    const spriteRaw = e.sprite && typeof e.sprite === "object" && !Array.isArray(e.sprite)
      ? (e.sprite as Record<string, unknown>)
      : null;
    const spriteName = typeof e.sprite_name === "string" && e.sprite_name.trim()
      ? e.sprite_name.trim()
      : spriteRaw && typeof spriteRaw.name === "string" && spriteRaw.name.trim()
        ? spriteRaw.name.trim()
        : "";
    if (!spriteName) {
      throw new Error(`sprites: ${op} failed: fork event missing sprite_name`);
    }
    return spriteName;
  }
  throw new Error(`sprites: ${op} failed: missing final fork event`);
}

/**
 * Checkpoint-list result: checkpoint ids from a `{checkpoints: [...]}`
 * or `{items: [...]}` body whose entries are id strings or objects
 * carrying `id` or `checkpoint_id`. The live list shape is unverified,
 * so both envelopes stay accepted here, defensively, in this one place.
 */
function parseCheckpointList(text: string, op: string): string[] {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`sprites: ${op} failed: unrecognized response shape`);
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) {
    throw new Error(`sprites: ${op} failed: unrecognized response shape`);
  }
  const root = j as Record<string, unknown>;
  const entries = Array.isArray(root.checkpoints)
    ? root.checkpoints
    : Array.isArray(root.items)
      ? root.items
      : null;
  if (!entries) {
    throw new Error(`sprites: ${op} failed: unrecognized response shape`);
  }
  const ids: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string" && entry.trim()) {
      ids.push(entry.trim());
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const rec = entry as Record<string, unknown>;
      const id = typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : typeof rec.checkpoint_id === "string" && rec.checkpoint_id.trim()
          ? rec.checkpoint_id.trim()
          : "";
      if (!id) throw new Error(`sprites: ${op} failed: unrecognized response shape`);
      ids.push(id);
    } else {
      throw new Error(`sprites: ${op} failed: unrecognized response shape`);
    }
  }
  return ids;
}

/**
 * The Sprites 2 exec API's own ceiling for `timeout_ms`: a larger
 * value is refused with `timeout_ms_too_large` (ExecRequest in the
 * 2026-12-01 OpenAPI). The daemon's longest exec, the attached
 * bootstrap, asks for its 600s budget plus 5s of slack, so the clamp
 * costs it nothing the API could ever grant.
 */
export const SPRITES_EXEC_MAX_TIMEOUT_MS = 600_000;

/**
 * The `timeout_ms` an exec request carries to the API: the caller's
 * timeout (or the provider default) clamped into the API's accepted
 * range. A non-finite request means the caller set no real limit, so
 * the API gets its maximum and the daemon's own timers stay the only
 * authority. The client-side abort timer is NOT clamped: it keeps the
 * caller's value, so a caller past the cap still ends on its own
 * timer, with the API's kill as the backstop a moment earlier.
 */
export function execApiTimeoutMs(requestedMs: number): number {
  if (!Number.isFinite(requestedMs)) return SPRITES_EXEC_MAX_TIMEOUT_MS;
  return Math.max(1, Math.min(SPRITES_EXEC_MAX_TIMEOUT_MS, Math.round(requestedMs)));
}

/**
 * Fold a Sprites 2 exec response body (NDJSON events) into
 * stdout / stderr / exit_code.
 *
 * The stream is an `exec_status` event, then `stdout` / `stderr`
 * output events as output arrives, then a final `exec` event with
 * `exit_status`. Output events are authoritative: the spec gives them
 * all of the output, while the final event's own stdout/stderr copies
 * are capped at `max_output_bytes` — so the final copies only fill in
 * for a stream that carried no output events at all. Each event's
 * `data` decodes on its own: base64 when the event says so (the
 * provider requests base64 so command output survives byte-exact,
 * which the framed Sprites 1 stream also carried), UTF-8 text
 * otherwise. A command the API kills (its `timeout_ms` cap) ends the
 * stream with an `error` event instead of the final event; that folds
 * to exit 1 with the error detail on stderr, the same shape the
 * framed parser produced for a stream with no exit frame. A stream
 * with neither a final event nor an error event ended abnormally and
 * also reports failure rather than guessing success.
 */
export function parseSpritesExecEvents(text: string): ExecResult {
  const events = parseNdjsonEvents(text, "exec");
  const stdoutParts: Buffer[] = [];
  const stderrParts: Buffer[] = [];
  let sawStdoutEvent = false;
  let sawStderrEvent = false;
  let exitCode: number | null = null;
  let finalStdout: string | null = null;
  let finalStderr: string | null = null;
  let errorDetail: string | null = null;
  const decode = (data: string, encoding: unknown): Buffer =>
    encoding === "base64" ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
  for (const e of events) {
    if (e.type === "stdout" || e.type === "stderr") {
      const buf = decode(typeof e.data === "string" ? e.data : "", e.encoding);
      if (e.type === "stdout") {
        stdoutParts.push(buf);
        sawStdoutEvent = true;
      } else {
        stderrParts.push(buf);
        sawStderrEvent = true;
      }
    } else if (e.type === "exec") {
      if (typeof e.exit_status === "number") exitCode = e.exit_status;
      if (typeof e.stdout === "string") finalStdout = decode(e.stdout, e.encoding).toString("utf8");
      if (typeof e.stderr === "string") finalStderr = decode(e.stderr, e.encoding).toString("utf8");
    } else if (e.type === "error") {
      errorDetail = ndjsonErrorDetail(e) ?? "unknown error";
    }
    // exec_status and any other event types carry no output.
  }
  let stdout = Buffer.concat(stdoutParts).toString("utf8");
  let stderr = Buffer.concat(stderrParts).toString("utf8");
  if (!sawStdoutEvent && finalStdout !== null) stdout = finalStdout;
  if (!sawStderrEvent && finalStderr !== null) stderr = finalStderr;
  if (errorDetail !== null) {
    if (stderr && !stderr.endsWith("\n")) stderr += "\n";
    stderr += errorDetail;
  }
  if (exitCode === null) {
    // No final exec event: the stream ended abnormally (an API kill
    // lands here too, with its error detail already on stderr).
    // Report failure rather than guessing success.
    if (errorDetail === null) {
      if (stderr && !stderr.endsWith("\n")) stderr += "\n";
      stderr += "sprites exec: response stream ended without a final exec event";
    }
    exitCode = 1;
  }
  return { stdout, stderr, exit_code: exitCode };
}

export class SpritesExecChannel implements ExecChannel {
  readonly workdir = "$HOME/cac-workspace";

  constructor(
    private spriteName: string,
    private api: SpritesApi,
  ) {}

  async run(command: string, opts: { input?: string; timeout_ms?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    // mkdir -p first, always: on a fresh sprite the workspace does not
    // exist yet, so a bare `cd` prefix deadlocks the bootstrap (learned
    // live 2026-12-05 — createSession's own mkdir call cd'd into the
    // directory it was about to create). The mkdir is idempotent, so
    // paying it on every exec is the simple correct shape.
    let full = `mkdir -p "${this.workdir}" && cd "${this.workdir}" && ${command}`;
    if (opts.input !== undefined) {
      // The exec shape has no stdin field, so deliver stdin as a base64
      // temp file redirected into the command.
      const b64 = Buffer.from(opts.input, "utf8").toString("base64");
      full = `printf '%s' '${b64}' | base64 -d > /tmp/.cac-stdin && ${full} < /tmp/.cac-stdin`;
    }
    return this.api.exec(this.spriteName, full, opts.timeout_ms, opts.signal);
  }
}

class SpritesApi {
  constructor(
    private token: string,
    private baseUrl: string,
    private timeoutMs: number,
    private onApiResult?: SpritesOptions["onApiResult"],
  ) {}
  private report(outcome: "ok" | "http_error" | "network_error", status?: number): void {
    try { this.onApiResult?.({ outcome, ...(status !== undefined ? { status } : {}) }); } catch { /* must not break request */ }
  }

  private async fetchWithTimeout(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
    timeoutMs?: number,
  ): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: init.method,
        headers: { Authorization: `Bearer ${this.token}`, "Sprites-Api-Version": SPRITES_API_VERSION, ...init.headers },
        body: init.body,
        signal: ctrl.signal,
      });
      this.report(res.status < 400 ? "ok" : "http_error", res.status);
      return res;
    } catch (err) {
      this.report("network_error");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    };
    const res = await this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      timeoutMs,
    );
    return { status: res.status, text: await res.text() };
  }

  /**
   * POST /v1/sprites with {"name": name}. Returns the created sprite.
   * The create response carries the sprite's generation (`backend`),
   * and creation reads it back (ENC-1123): a confirmed result other
   * than Sprites 2 deletes the new sprite and throws a
   * SpritesGenerationError, so a gen-1 sprite never lingers as a
   * billed resource and the caller never proceeds on one. A create
   * response that names no generation is confirmed by a getSprite
   * read-back before any delete decision.
   */
  async createSprite(name: string): Promise<SpriteInfo> {
    const res = await this.requestJson("POST", "/v1/sprites", { name });
    assertHttpOk(res, `create ${name}`);
    let info: SpriteInfo | null;
    try {
      info = spriteInfoFrom(JSON.parse(res.text) as unknown, name);
    } catch {
      info = null;
    }
    if (!info || (info.backend !== SPRITES_2_BACKEND && info.backend !== "sprites_1")) {
      // The create response names no generation (or does not parse at
      // all): confirm with an authoritative read-back before deciding
      // the sprite's fate, so a response-shape gap never destroys a
      // healthy Sprites 2 sprite (ENC-1123 review). A Sprites 2
      // read-back proceeds; a read-back naming Sprites 1 is
      // authoritative; only a failed read-back leaves the generation
      // unconfirmed.
      const readBack = await this.getSprite(name).catch(() => null);
      if (readBack?.backend === SPRITES_2_BACKEND) return readBack;
      if (readBack) info = readBack;
    }
    if (!info || info.backend !== SPRITES_2_BACKEND) {
      const deleteFailure = await this.deleteSprite(name).then(
        () => null,
        (err: unknown) => (err instanceof Error ? err.message : String(err)),
      );
      const outcome = deleteFailure
        ? `; deleting it failed too (${deleteFailure})`
        : "; the sprite was deleted";
      if (info) generationGate(info, `create ${name}`, outcome);
      throw generationError(
        `create ${name} returned an unreadable response, so its generation is unconfirmed${outcome}`,
      );
    }
    return info;
  }

  /** GET /v1/sprites/{name} → the sprite, including its generation. */
  async getSprite(name: string): Promise<SpriteInfo> {
    const res = await this.requestJson("GET", `/v1/sprites/${encodeURIComponent(name)}`);
    assertHttpOk(res, `get ${name}`);
    return spriteInfoFrom(JSON.parse(res.text) as unknown, name);
  }

  /** GET /v1/sprites → {sprites: [...], org: {...}}. */
  async listSprites(): Promise<SpriteList> {
    const res = await this.requestJson("GET", "/v1/sprites");
    assertHttpOk(res, "list");
    const j = JSON.parse(res.text) as Record<string, unknown>;
    const sprites = Array.isArray(j.sprites) ? (j.sprites as SpriteInfo[]) : [];
    const org = j.org && typeof j.org === "object" ? (j.org as Record<string, unknown>) : null;
    return { sprites, org };
  }

  /** DELETE /v1/sprites/{name}; the API answers 204 with no body. */
  async deleteSprite(name: string): Promise<void> {
    const res = await this.requestJson("DELETE", `/v1/sprites/${encodeURIComponent(name)}`);
    assertHttpOk(res, `delete ${name}`);
  }

  /** POST /v1/sprites/{name}/checkpoint; NDJSON progress, final info `ID: <id>`. */
  async createCheckpoint(name: string, opts: CreateCheckpointOpts): Promise<string> {
    const op = `create checkpoint on ${name}`;
    const body: Record<string, string> = {};
    if (opts.id !== undefined) body.id = opts.id;
    if (opts.comment !== undefined) body.comment = opts.comment;
    const res = await this.requestJson(
      "POST",
      `/v1/sprites/${encodeURIComponent(name)}/checkpoint`,
      body,
    );
    assertHttpOk(res, op);
    return parseCreateCheckpointResult(parseNdjsonEvents(res.text, op), op);
  }

  /** POST /v1/sprites/{name}/fork; NDJSON progress, final fork event. Returns the forked sprite name. */
  async forkSprite(name: string, opts: { id: string; new_sprite_name?: string }): Promise<string> {
    const op = `fork ${name}`;
    const body: Record<string, string> = { id: opts.id };
    if (opts.new_sprite_name !== undefined) body.new_sprite_name = opts.new_sprite_name;
    const res = await this.requestJson(
      "POST",
      `/v1/sprites/${encodeURIComponent(name)}/fork`,
      body,
    );
    assertHttpOk(res, op);
    return parseForkResult(parseNdjsonEvents(res.text, op), op);
  }

  /** GET /v1/sprites/{name}/checkpoints → checkpoint ids. */
  async listCheckpoints(name: string): Promise<string[]> {
    const op = `list checkpoints on ${name}`;
    const res = await this.requestJson(
      "GET",
      `/v1/sprites/${encodeURIComponent(name)}/checkpoints`,
    );
    assertHttpOk(res, op);
    return parseCheckpointList(res.text, op);
  }

  /** DELETE /v1/sprites/{name}/checkpoints/{checkpoint_id}. */
  async deleteCheckpoint(name: string, checkpointId: string): Promise<void> {
    const op = `delete checkpoint ${checkpointId} on ${name}`;
    const res = await this.requestJson(
      "DELETE",
      `/v1/sprites/${encodeURIComponent(name)}/checkpoints/${encodeURIComponent(checkpointId)}`,
    );
    assertHttpOk(res, op);
  }

  /**
   * POST /v1/sprites/{name}/exec in the Sprites 2 shape: a JSON body
   * with argv ["bash", "-c", command] (this provider's channel runs
   * shell command strings), the caller's timeout forwarded as
   * `timeout_ms`, and base64 output encoding so command output
   * survives byte-exact. The response is the NDJSON event stream
   * folded by parseSpritesExecEvents.
   *
   * The `timeout_ms` forward is the point (ENC-1126): the API kills
   * any command that runs past it and defaults to 30 seconds when it
   * is absent, while the Sprites 1 shape this replaces had no timeout
   * field at all — so a long attached exec (the bootstrap) died at
   * exactly 30s on Sprites 2 while its daemon-side budget was 600s.
   * execApiTimeoutMs clamps the value into the API's range; the
   * client-side abort timer below keeps the caller's unclamped value.
   */
  async exec(name: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const url = `${this.baseUrl}/v1/sprites/${encodeURIComponent(name)}/exec`;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    // Keep the timer armed across both response headers and streaming body
    // download so a long attached exec still enforces its timeout.
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Sprites-Api-Version": SPRITES_API_VERSION,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          argv: ["bash", "-c", command],
          timeout_ms: execApiTimeoutMs(timeoutMs ?? this.timeoutMs),
          output_encoding: "base64",
        }),
        signal: ctrl.signal,
      });
      this.report(res.status < 400 ? "ok" : "http_error", res.status);
      const raw = Buffer.from(await res.arrayBuffer());
      if (res.status < 200 || res.status >= 300) {
        return {
          stdout: "",
          stderr: `sprites exec failed: HTTP ${res.status}: ${raw.toString("utf8").slice(0, 300)}`,
          exit_code: 1,
        };
      }
      return parseSpritesExecEvents(raw.toString("utf8"));
    } catch (err) {
      this.report("network_error");
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export function spriteNameFor(spec: SessionSpec): string {
  // Sprites rejects names that end in a hyphen ("invalid sprite name
  // format", learned live 2026-12-05: a 24-char UUID slice ends mid-group
  // on a '-'). The shared builder uses hex digits only and trims the
  // tenant segment, so the name always starts and ends alphanumeric.
  // Sprite names are at most 64 bytes, start with a letter/digit, use
  // only letters, digits, "_", "." and "-", contain no "--", and are
  // stored lowercase; the shared segment plus the fixed affixes stays
  // within all of those bounds.
  return providerVmNameFor(spec);
}

/** New-scheme tenant segment: readable part (<=8 chars) + "-<hash16>". */
function isNewTenantSegment(segment: string): boolean {
  if (!/-([a-f0-9]{16})$/.test(segment)) return false;
  const readable = segment.slice(0, -17);
  return (
    readable.length >= 1 &&
    readable.length <= 8 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(readable)
  );
}

/** Legacy tenant segment (sanitized tenant id, at most 16 chars). */
function isLegacyTenantSegment(segment: string): boolean {
  return (
    segment.length <= 16 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(segment) &&
    !segment.includes("--")
  );
}

/**
 * Classify a sprite name once: every per-kind parser below is a thin
 * filter over this. Checkpoint names carry a `-ckpt` suffix
 * (`cac-<seg>-<unique16>-ckpt`), which the anchored session parse
 * rejects. The shipped infix form (`cac-<seg>-ckpt-<unique16>`) is
 * also classified checkpoint, checked before the session parse so a
 * straggler source is swept/counted as checkpoint, never reaped as a
 * session. Residual ambiguity: a legacy session sprite whose tenant
 * segment literally ends in `-ckpt` reads as infix checkpoint; that
 * tenant shape has no shipped sessions under the names in use.
 * Verify exclusion mirrors the session branch: `-verify` counts only
 * when the stripped segment is a tenant segment and the unstripped
 * segment is not itself a valid session segment (session wins ties).
 */
export type SpriteNameKind = "session" | "verify" | "checkpoint";
export function parseSpriteName(
  name: string,
): { kind: SpriteNameKind; scheme: "new" | "legacy"; segment: string } | null {
  if (!name.startsWith("cac-")) return null;
  if (name.endsWith("-ckpt")) {
    const base = name.slice(0, -"-ckpt".length);
    if (!/-[a-f0-9]{16}$/.test(base)) return null;
    const segment = base.slice(4, base.length - 17);
    if (isNewTenantSegment(segment)) return { kind: "checkpoint", scheme: "new", segment };
    if (isLegacyTenantSegment(segment)) return { kind: "checkpoint", scheme: "legacy", segment };
    return null;
  }
  if (!/-[a-f0-9]{16}$/.test(name)) return null;
  const segment = name.slice(4, name.length - 17);
  if (!segment) return null;
  if (segment.endsWith("-ckpt")) {
    const stripped = segment.slice(0, -"-ckpt".length);
    if (isNewTenantSegment(stripped)) return { kind: "checkpoint", scheme: "new", segment: stripped };
    if (isLegacyTenantSegment(stripped)) return { kind: "checkpoint", scheme: "legacy", segment: stripped };
    return null;
  }
  if (segment.endsWith("-verify")) {
    const stripped = segment.slice(0, -"-verify".length);
    const strippedIsTenant = isNewTenantSegment(stripped) || isLegacyTenantSegment(stripped);
    const unstrippedIsSession = isNewTenantSegment(segment) || isLegacyTenantSegment(segment);
    if (strippedIsTenant && !unstrippedIsSession) {
      return { kind: "verify", scheme: isNewTenantSegment(stripped) ? "new" : "legacy", segment: stripped };
    }
  }
  if (isNewTenantSegment(segment)) return { kind: "session", scheme: "new", segment };
  if (isLegacyTenantSegment(segment)) return { kind: "session", scheme: "legacy", segment };
  return null;
}

export function parseSessionSpriteName(
  name: string,
): { scheme: "new" | "legacy"; segment: string } | null {
  const p = parseSpriteName(name);
  return p?.kind === "session" ? { scheme: p.scheme, segment: p.segment } : null;
}

export function parseCheckpointSpriteName(
  name: string,
): { scheme: "new" | "legacy"; segment: string } | null {
  const p = parseSpriteName(name);
  return p?.kind === "checkpoint" ? { scheme: p.scheme, segment: p.segment } : null;
}

/**
 * Sprite names a recorded verify session derives for a tenant, in both
 * naming schemes. The new-scheme name comes from the shared builder; the
 * legacy form replicates its unique-part derivation over the legacy
 * tenant segment, so pre-ENC-809 orphans stay derivable from the same
 * persisted session id.
 */
function derivedVerifySpriteNames(tenantId: string, verifySessionId: string): [string, string] {
  const unique = verifySessionId.replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 16);
  return [
    providerVmNameFor({
      tenant_id: tenantId,
      session_id: verifySessionId,
      environment: "",
      project: "",
      purpose: "verify",
    }),
    `cac-${sharedLegacyTenantSegment(tenantId)}-verify-${unique}`,
  ];
}

export class SpritesProvider implements ComputeProvider {
  readonly name = "sprites";
  readonly bootstrapStrategy = "attached" as const;
  readonly requiresBackgroundKeepalive = true;
  private api: SpritesApi | null;
  private reason: string | null;
  private warn: (msg: string) => void;
  private flaggedUnrecorded = new Set<string>();

  constructor(opts: SpritesOptions = {}) {
    // Token sources, in order: explicit option, SPRITES_TOKEN,
    // CAC_SPRITES_TOKEN, then the file named by CAC_SPRITES_TOKEN_FILE.
    // The file route exists so the owner can install the credential into
    // the daemon's machine himself (e.g. via the sprite CLI) without the
    // token ever passing through Muse's vault, chat, or this process's
    // environment spec.
    let token = opts.token ?? process.env.SPRITES_TOKEN ?? process.env.CAC_SPRITES_TOKEN;
    const tokenFile = process.env.CAC_SPRITES_TOKEN_FILE;
    if (!token && tokenFile) {
      try {
        token = readFileSync(tokenFile, "utf8").trim() || undefined;
      } catch {
        token = undefined;
      }
    }
    this.warn = opts.warn ?? ((msg) => process.stderr.write(`${msg}\n`));
    const baseUrl = (opts.baseUrl ?? process.env.CAC_SPRITES_API_URL ?? "https://api.sprites.dev").replace(/\/$/, "");
    if (!token) {
      this.api = null;
      this.reason =
        "sprites provider unavailable: no Fly/Sprites credentials (set SPRITES_TOKEN or CAC_SPRITES_TOKEN_FILE once Sean provides an account)";
    } else {
      this.api = new SpritesApi(token, baseUrl, opts.timeoutMs ?? 30_000, opts.onApiResult);
      this.reason = null;
    }
  }

  available(): boolean {
    return this.api !== null;
  }

  unavailableReason(): string | null {
    return this.reason;
  }

  /** List the org's sprites (GET /v1/sprites). Throws when unavailable. */
  async listSprites(): Promise<SpriteList> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    return this.api.listSprites();
  }

  /**
   * Open a channel on a provisioned sprite and ensure its workspace
   * exists. On mkdir failure the sprite is deleted so a failed create
   * never leaks a billed resource (learned live 2026-12-05, the first
   * failed bootstrap left an orphan behind).
   */
  private async openProvisionedSession(name: string): Promise<ProviderSession> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const channel = new SpritesExecChannel(name, this.api);
    const mk = await channel.run(`mkdir -p "${channel.workdir}"`);
    if (mk.exit_code !== 0) {
      await this.api.deleteSprite(name).catch(() => {});
      throw new Error(`sprites: could not create workspace in ${name}: ${mk.stderr.slice(0, 300)}`);
    }
    return { provider_ref: name, channel };
  }

  async createSession(spec: SessionSpec): Promise<ProviderSession> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const name = spriteNameFor(spec);
    await this.api.createSprite(name);
    return this.openProvisionedSession(name);
  }

  async destroySession(session: ProviderSession): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.deleteSprite(session.provider_ref);
  }

  private async listSpritesWhere(
    keep: (name: string) => boolean,
  ): Promise<ProviderVmRef[]> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const { sprites } = await this.api.listSprites();
    return sprites
      .filter((s) => typeof s.name === "string" && keep(s.name))
      .map((s) => ({ provider_ref: s.name, label: s.name }));
  }

  private listByKind(kind: SpriteNameKind): Promise<ProviderVmRef[]> {
    return this.listSpritesWhere((name) => parseSpriteName(name)?.kind === kind);
  }

  async listSessionVms(): Promise<ProviderVmRef[]> {
    return this.listByKind("session");
  }

  async listQuotaVms(): Promise<{ sessions: ProviderVmRef[]; checkpoints: ProviderVmRef[] }> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const { sprites } = await this.api.listSprites();
    const sessions: ProviderVmRef[] = [];
    const checkpoints: ProviderVmRef[] = [];
    for (const s of sprites) {
      if (typeof s.name !== "string") continue;
      const kind = parseSpriteName(s.name)?.kind;
      if (kind === "session") sessions.push({ provider_ref: s.name, label: s.name });
      else if (kind === "checkpoint") checkpoints.push({ provider_ref: s.name, label: s.name });
    }
    return { sessions, checkpoints };
  }

  async listVerificationVms(
    tenantId: string,
    recordedVerifySessionIds?: ReadonlySet<string>,
    otherTenantsRecordedVerifySessionIds?: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<OrphanVerifyVm[]> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    // ENC-1121: the Sprites API carries no tenancy metadata (create sends
    // {"name"} only), so a name is candidacy, never proof. A listed sprite
    // counts for this tenant only when its name derives from a verify
    // session id the daemon recorded for this tenant (`env.publish_started`
    // persists the id before creation; settled verify metering records
    // persist it after teardown). Sprites without a record fail closed.
    // The unrecorded warning keys on a prefix match for this tenant in
    // either naming scheme, judged by prefix alone so a short tenant's
    // legacy verify name warns even though it parses as a session name.
    // A sprite recorded under any other tenant stays silent: tenants can
    // share one legacy segment, so the daemon passes every boot tenant's
    // recorded ids and the names they derive suppress the warning here.
    // Without that cross-tenant map the caller has offered no suppression
    // evidence, so legacy prefix matches stay silent (the earlier
    // behavior) while new-scheme matches, unique to this tenant, still
    // warn. Listing stays scoped to this tenant's recorded names either
    // way.
    const recordedNames = new Set<string>();
    for (const sid of recordedVerifySessionIds ?? []) {
      for (const n of derivedVerifySpriteNames(tenantId, sid)) recordedNames.add(n);
    }
    const otherRecordedNames = new Set<string>();
    if (otherTenantsRecordedVerifySessionIds) {
      for (const [otherTenantId, otherSessionIds] of otherTenantsRecordedVerifySessionIds) {
        if (otherTenantId === tenantId) continue;
        for (const sid of otherSessionIds) {
          for (const n of derivedVerifySpriteNames(otherTenantId, sid)) otherRecordedNames.add(n);
        }
      }
    }
    const newVerifyPrefix = `cac-${tenantNameSegment(tenantId)}-verify-`;
    const legacyVerifyPrefix = `cac-${sharedLegacyTenantSegment(tenantId)}-verify-`;
    const matchesVerifyPrefix = (name: string, prefix: string): boolean =>
      name.startsWith(prefix) && /^[a-f0-9]{16}$/.test(name.slice(prefix.length));
    const { sprites } = await this.api.listSprites();
    const results: OrphanVerifyVm[] = [];
    for (const s of sprites) {
      if (typeof s.name !== "string") continue;
      // Recorded proof first, ahead of any name parse. A legacy verify
      // name for a short tenant parses as a session name (session wins
      // ties), so a parse-kind gate here would drop a proven orphan.
      if (recordedNames.has(s.name)) {
        results.push({ provider_ref: s.name, label: s.name });
        continue;
      }
      if (otherRecordedNames.has(s.name)) continue;
      const candidate =
        matchesVerifyPrefix(s.name, newVerifyPrefix) ||
        (otherTenantsRecordedVerifySessionIds !== undefined && matchesVerifyPrefix(s.name, legacyVerifyPrefix));
      if (candidate && !this.flaggedUnrecorded.has(s.name)) {
        this.flaggedUnrecorded.add(s.name);
        this.warn(
          `[cac] sprites: excluded verification sprite ${s.name} with no recorded tenancy proof; operator cleanup required`,
        );
      }
    }
    return results;
  }

  async listCheckpointVms(): Promise<ProviderVmRef[]> {
    // Org-wide: retained checkpoint source sprites hold one of the
    // org's free-plan sprites each, regardless of tenant segment.
    return this.listByKind("checkpoint");
  }

  async destroyByRef(providerRef: string): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.deleteSprite(providerRef);
  }

  channelForRef(providerRef: string, _workdir: string | null): SpritesExecChannel | null {
    if (!this.api) return null;
    return new SpritesExecChannel(providerRef, this.api);
  }

  /**
   * Deliver a bootstrap file through the session's exec channel
   * (deliverFileViaExec in channel.ts), never the fs/write API.
   * On Sprites 2 the file API writes files that belong to root —
   * Fly's Sprites 2 docs state it outright and route file work
   * through exec — so the mode-0700 bootstrap script delivered that
   * way was root-owned and the exec user could not read it: the
   * harness died at its `source` line with EACCES (ENC-1125, the
   * live publish failure after the Sprites 2 switch; the mode-0400
   * vault token file broke at the same seam). A file the exec user
   * writes itself carries exactly the requested mode and owner on
   * both generations, and the owner can delete it from a sticky
   * /tmp afterward.
   */
  async writeBootstrapFile(session: ProviderSession, file: BootstrapFile): Promise<string> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const failed = await deliverFileViaExec(session.channel, {
      path: file.path,
      content: file.content,
      mode: normalizeBootstrapMode(file.mode),
    });
    if (failed) {
      throw new Error(
        `sprites: writeBootstrapFile ${file.path} on ${session.provider_ref} failed: exit ${failed.exit_code}: ${failed.stderr.slice(0, 300)}`,
      );
    }
    return file.path;
  }

  async createCheckpoint(
    source_ref: string,
    opts: CreateCheckpointOpts,
  ): Promise<{ checkpoint_id: string }> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const checkpoint_id = await this.api.createCheckpoint(source_ref, opts);
    return { checkpoint_id };
  }

  /**
   * ENC-1123: refuse a checkpoint restore whose source sprite sits on
   * Sprites 1, before any fork attempt. Forking exists only on Sprites
   * 2, and on a Sprites 1 organization the fork route answers a 404
   * (the live ENC-1118 failure), which reads as a transient provider
   * error. Reading the source generation back first turns that into a
   * refusal that names the actual problem and its one-time fix. Any
   * 404 on the read itself carries the same meaning here: the
   * Sprites 2 API holds no such source, which is how a Sprites 1
   * checkpoint source presents, and the re-publish step in the fix
   * covers a reaped source the same way.
   */
  private async assertCheckpointSourceGen2(source_ref: string): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    let info: SpriteInfo;
    try {
      info = await this.api.getSprite(source_ref);
    } catch (err) {
      if (err instanceof SpritesHttpError && err.status === 404) {
        throw generationError(
          `the Sprites 2 API cannot read checkpoint source ${source_ref} (HTTP 404), which is how a Sprites 1 checkpoint source presents. ${REPUBLISH_SUFFIX}`,
        );
      }
      throw err;
    }
    generationGate(
      info,
      `checkpoint source ${source_ref}`,
      `, and forking exists only on Sprites 2. ${REPUBLISH_SUFFIX}`,
    );
  }

  async createSessionFromCheckpoint(
    spec: SessionSpec,
    source: CheckpointSource,
  ): Promise<ProviderSession> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.assertCheckpointSourceGen2(source.source_ref);
    const name = spriteNameFor(spec);
    try {
      const forkedName = await this.api.forkSprite(source.source_ref, {
        id: source.checkpoint_id,
        new_sprite_name: name,
      });
      // The fork creates a new sprite; read its generation back too,
      // so a session never starts on a sprite the gate has not seen
      // (ENC-1123 review). A refusal lands in the cleanup below.
      const forked = await this.api.getSprite(forkedName);
      generationGate(forked, `forked sprite ${forkedName}`);
      return await this.openProvisionedSession(forkedName);
    } catch (err) {
      // Best-effort cleanup of any partial fork under the intended
      // name, so a failed restore never leaks a billed sprite.
      await this.api.deleteSprite(name).catch(() => {});
      throw err;
    }
  }

  async deleteCheckpoint(source_ref: string, checkpoint_id: string): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.deleteCheckpoint(source_ref, checkpoint_id);
  }

  async listCheckpoints(source_ref: string): Promise<string[]> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    return this.api.listCheckpoints(source_ref);
  }
}
