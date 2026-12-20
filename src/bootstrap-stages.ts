// Per-stage timing for clean-room bootstrap replays (ENC-1079).
//
// A setup script may delimit stages with inert comment markers:
//
//   # cac-stage: jdk
//   <commands>
//   # cac-stage: android-sdk
//   <commands>
//
// Markers must be top-level comments: a marker line inside a heredoc
// body, a string, or a function body is data or definition text, not a
// stage boundary. The scanner below skips heredoc bodies and function
// definitions on a best-effort textual basis; authors should still
// keep markers at the top level of the script.
//
// Markers are comments, so an uninstrumented runner executes the exact
// same script. The bootstrap runner (env-bootstrap.ts) runs the
// byte-identical script file under a bash trap harness that watches for
// execution crossing a marker line and appends machine-readable timing
// lines (CAC_STAGE prefix, JSON payload) to a side file. This module
// owns the pure pieces: marker parsing, boundary computation, timing
// line parsing, and payload sanitizing for the event folds. Scripts
// without markers replay as a single stage named "script"; commands
// before the first marker form the "preamble" stage.

import type { BootstrapStageTiming } from "./types.js";

/** One stage boundary: the stage starts at the first command whose line number is greater than `line`. */
export interface StageBoundary {
  line: number;
  name: string;
}

const STAGE_MARKER_RE = /^\s*#\s*cac-stage:\s*([A-Za-z0-9][A-Za-z0-9_-]{0,63})\s*$/;

export const STAGE_LINE_PREFIX = "CAC_STAGE\t";
export const MAX_STAGE_TIMINGS = 128;

const HEREDOC_OPEN_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1(?:\s|$)/;
const FUNCTION_OPEN_RE = /^\s*(?:function\s+)?[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)\s*\{/;

function braceDelta(line: string): number {
  let delta = 0;
  for (const ch of line) {
    if (ch === "{") delta += 1;
    else if (ch === "}") delta -= 1;
  }
  return delta;
}

/**
 * Extract the stage markers declared in a setup script, in file order.
 * Lines inside heredoc bodies and function definitions are skipped so
 * a marker-shaped line in data or in a function body cannot become a
 * phantom boundary; the tracking is textual and best-effort (braces in
 * strings can throw the function-depth count off), which is why the
 * header asks authors to keep markers at the top level.
 */
export function parseStageMarkers(script: string): StageBoundary[] {
  const out: StageBoundary[] = [];
  const lines = script.split("\n");
  let heredoc: { delimiter: string; stripTabs: boolean } | null = null;
  let functionDepth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (heredoc) {
      const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === heredoc.delimiter) heredoc = null;
      continue;
    }
    if (functionDepth > 0) {
      functionDepth += braceDelta(line);
      continue;
    }
    const hd = HEREDOC_OPEN_RE.exec(line);
    if (hd) {
      heredoc = { delimiter: hd[2], stripTabs: line.includes("<<-") };
      continue;
    }
    if (FUNCTION_OPEN_RE.test(line)) {
      functionDepth = Math.max(braceDelta(line), 0);
      continue;
    }
    const m = STAGE_MARKER_RE.exec(line);
    if (m) out.push({ line: i + 1, name: m[1] });
  }
  return out;
}

/**
 * Boundaries the runner watches. A marker at line L activates at the
 * first command on a later line, so the synthetic "preamble"/"script"
 * boundaries sit at line 0 and cover any command from line 1 on.
 */
export function stageBoundaries(script: string): StageBoundary[] {
  const markers = parseStageMarkers(script);
  if (markers.length === 0) return [{ line: 0, name: "script" }];
  const out: StageBoundary[] = [];
  if (markers[0].line > 1) out.push({ line: 0, name: "preamble" });
  out.push(...markers);
  return out;
}

function finishStage(open: { stage: string; startMs: number }, endMs: number, exitCode: number | null): BootstrapStageTiming {
  const end = Math.max(endMs, open.startMs);
  return {
    stage: open.stage,
    start_ms: open.startMs,
    end_ms: end,
    duration_ms: end - open.startMs,
    exit_code: exitCode,
  };
}

/**
 * Parse the timing lines the runner harness appended to the stage file.
 * Lines pair up as start/end per stage in execution order. A stage left
 * open at the end of the file (the run was killed before its EXIT trap
 * could close it) is closed with the fallback end time and exit code.
 * Malformed lines are ignored.
 */
export function parseBootstrapStageTimings(
  text: string,
  fallback: { endMs: number; exitCode: number | null },
): BootstrapStageTiming[] {
  const out: BootstrapStageTiming[] = [];
  let open: { stage: string; startMs: number } | null = null;
  for (const rawLine of text.split("\n")) {
    if (!rawLine.startsWith(STAGE_LINE_PREFIX)) continue;
    let rec: unknown;
    try {
      rec = JSON.parse(rawLine.slice(STAGE_LINE_PREFIX.length));
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    const r = rec as Record<string, unknown>;
    if (typeof r.stage !== "string" || typeof r.ms !== "number" || !Number.isFinite(r.ms)) continue;
    if (r.event === "start") {
      // A duplicate start for the stage already open (a stray harness
      // line from a shell fork) keeps the original start time.
      if (open && open.stage === r.stage) continue;
      if (open) out.push(finishStage(open, r.ms, null));
      open = { stage: r.stage, startMs: r.ms };
    } else if (r.event === "end") {
      if (open && open.stage === r.stage) {
        out.push(finishStage(open, r.ms, typeof r.exit_code === "number" ? r.exit_code : null));
        open = null;
      }
    }
    if (out.length >= MAX_STAGE_TIMINGS) {
      open = null;
      break;
    }
  }
  if (open) out.push(finishStage(open, fallback.endMs, fallback.exitCode));
  return out;
}

/**
 * Validate an untrusted stage-timing payload (an event payload being
 * folded) into BootstrapStageTiming entries. Returns null when the
 * value is not an array at all; malformed entries are dropped.
 */
export function sanitizeStageTimings(value: unknown): BootstrapStageTiming[] | null {
  if (!Array.isArray(value)) return null;
  const out: BootstrapStageTiming[] = [];
  for (const item of value.slice(0, MAX_STAGE_TIMINGS)) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.stage !== "string" ||
      typeof r.start_ms !== "number" ||
      typeof r.end_ms !== "number" ||
      typeof r.duration_ms !== "number"
    ) {
      continue;
    }
    out.push({
      stage: r.stage.slice(0, 64),
      start_ms: r.start_ms,
      end_ms: r.end_ms,
      duration_ms: r.duration_ms,
      exit_code: typeof r.exit_code === "number" ? r.exit_code : null,
    });
  }
  return out;
}
