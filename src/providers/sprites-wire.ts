// Sprites wire parsing: the pure NDJSON/JSON response folds for the
// Fly.io Sprites API, split out of sprites.ts (ENC-1126 review) so the
// provider file carries the API client and the session logic only.
// Every function here is a pure fold over a response body: no I/O, no
// timers. The checkpoint and fork folds stay strict — a malformed line
// throws, because those callers act on the parsed result. The exec fold
// is the deliberate exception: it tolerates a malformed line so partial
// command output survives, and reports failure instead of throwing,
// which is the shape ExecChannel callers expect from a command run.

import type { ExecResult } from "../types.js";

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

export function httpErrorDetail(text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    return errorDetailFromValue(j.error) || errorDetailFromValue(j);
  } catch {
    return "";
  }
}

export function parseNdjsonEvents(text: string, op: string): Record<string, unknown>[] {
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

/**
 * Checkpoint-create result. Accepted shapes, in order: the documented
 * final info event carrying `ID: <id>` in `data`, then a final event
 * carrying `checkpoint_id` or `id`. Anything else fails loudly.
 */
export function parseCreateCheckpointResult(events: Record<string, unknown>[], op: string): string {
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
export function parseForkResult(events: Record<string, unknown>[], op: string): string {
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
export function parseCheckpointList(text: string, op: string): string[] {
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
 * the API gets its maximum. How the daemon's own timers behave around
 * this value, and how an API kill that preempts a longer caller
 * timeout surfaces, is the exec caller's contract, documented at
 * SpritesApi.exec in sprites.ts.
 */
export function execApiTimeoutMs(requestedMs: number): number {
  if (!Number.isFinite(requestedMs)) return SPRITES_EXEC_MAX_TIMEOUT_MS;
  return Math.max(1, Math.min(SPRITES_EXEC_MAX_TIMEOUT_MS, Math.round(requestedMs)));
}

/**
 * True when an event is the API's own timeout kill: an error event
 * whose code is `exec_timeout`, the documented end of a command that
 * ran past its `timeout_ms` (ExecRequest in the 2026-12-01 OpenAPI).
 */
function isExecTimeoutEvent(event: Record<string, unknown>): boolean {
  if (event.type !== "error") return false;
  if (event.error === "exec_timeout" || event.code === "exec_timeout") return true;
  const err = event.error && typeof event.error === "object" && !Array.isArray(event.error)
    ? (event.error as Record<string, unknown>)
    : null;
  return err?.code === "exec_timeout";
}

/**
 * Parse an exec stream line by line, tolerating a malformed line: the
 * strict parseNdjsonEvents would throw the whole stream away, partial
 * output included, where the exec fold must keep what already arrived
 * and report failure. The first bad line's detail comes back as
 * `parseError`; the events parsed around it still fold.
 */
function parseExecEventsTolerant(text: string): { events: Record<string, unknown>[]; parseError: string | null } {
  const events: Record<string, unknown>[] = [];
  let parseError: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parseError ??= `invalid NDJSON line: ${trimmed.slice(0, 300)}`;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      parseError ??= `unexpected NDJSON event: ${trimmed.slice(0, 300)}`;
      continue;
    }
    events.push(parsed as Record<string, unknown>);
  }
  return { events, parseError };
}

export interface SpritesExecFold {
  result: ExecResult;
  /** True when the stream's error event is the API's timeout kill. */
  apiTimedOut: boolean;
}

/**
 * Fold a Sprites 2 exec response body (NDJSON events) into
 * stdout / stderr / exit_code, and report whether the API's timeout
 * kill ended the command.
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
 * framed parser produced for a stream with no exit frame. An error
 * event forces failure even when a final event still claims exit 0:
 * the API reported a broken run, so callers branching on exit_code
 * must not proceed as if the command succeeded. A malformed line
 * folds the same way — partial output kept, failure reported. A
 * stream with neither a final event nor an error event ended
 * abnormally and also reports failure rather than guessing success.
 */
export function foldSpritesExecEvents(text: string): SpritesExecFold {
  const { events, parseError } = parseExecEventsTolerant(text);
  const stdoutParts: Buffer[] = [];
  const stderrParts: Buffer[] = [];
  let sawStdoutEvent = false;
  let sawStderrEvent = false;
  let exitCode: number | null = null;
  let finalStdout: string | null = null;
  let finalStderr: string | null = null;
  let errorDetail: string | null = null;
  let apiTimedOut = false;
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
      if (isExecTimeoutEvent(e)) apiTimedOut = true;
    }
    // exec_status and any other event types carry no output.
  }
  let stdout = Buffer.concat(stdoutParts).toString("utf8");
  let stderr = Buffer.concat(stderrParts).toString("utf8");
  if (!sawStdoutEvent && finalStdout !== null) stdout = finalStdout;
  if (!sawStderrEvent && finalStderr !== null) stderr = finalStderr;
  const appendDetail = (detail: string) => {
    if (stderr && !stderr.endsWith("\n")) stderr += "\n";
    stderr += detail;
  };
  if (errorDetail !== null) appendDetail(errorDetail);
  if (parseError !== null) appendDetail(`sprites exec: ${parseError}`);
  if (exitCode === null) {
    // No final exec event: the stream ended abnormally (an API kill
    // lands here too, with its error detail already on stderr).
    // Report failure rather than guessing success.
    if (errorDetail === null && parseError === null) {
      appendDetail("sprites exec: response stream ended without a final exec event");
    }
    exitCode = 1;
  } else if (exitCode === 0 && (errorDetail !== null || parseError !== null)) {
    // The stream reported an error (or carried a line that did not
    // parse) alongside a success claim: the error wins.
    exitCode = 1;
  }
  return { result: { stdout, stderr, exit_code: exitCode }, apiTimedOut };
}

/** Fold a Sprites 2 exec response body into an ExecResult. */
export function parseSpritesExecEvents(text: string): ExecResult {
  return foldSpritesExecEvents(text).result;
}
