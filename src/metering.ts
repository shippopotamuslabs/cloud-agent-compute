// Usage metering (ENC-810): versioned rate card + settlement records.
// Money is integer micro-USD; cost prorates per second (ceil active ms
// to seconds, then seconds * perMinuteMicros / 60, integer math). The
// billed duration is active time (ENC-1140); wall-clock lifetimeMs stays
// on the record for display and history.
// Unknown/unpriced providers cost 0 and are still recorded. The
// default card prices everything at zero: real minutes at cost 0
// means "unconfigured", never "free compute".

/** A versioned price list. `perMinuteMicros` maps provider name to integer micros per minute. */
export interface RateCard {
  version: string;
  currency: string;
  perMinuteMicros: Record<string, number>;
}

/** Explicit zero-price default (ENC-810 D2): records always accumulate and cite this version. */
export const DEFAULT_RATE_CARD: RateCard = {
  version: "v0-unmetered",
  currency: "USD",
  perMinuteMicros: { local: 0, sprites: 0, "fly-machines": 0 },
};

export type MeteringKind = "session" | "setup" | "verify";

/** Who triggered settlement (ENC-810 D9: "reconcile" is reserved for the ENC-809 reconciler seam). */
export type MeteringSource = "stop" | "bootstrap-failure" | "reconcile" | "publish" | "boot-sweep";

/** Publish attribution carried by verify records (null fields when not cleanly available). */
export interface PublishAttribution {
  setupSessionId: string;
  verifySessionId: string;
  targetVersion: number | null;
  scriptRevision: number | null;
}

/**
 * Heartbeat cadence the active-time gap cap derives from. The event log
 * declares `session.heartbeat` but no emitter exists in-tree today (the
 * agent emits only tool/process/state events), so the only periodic
 * heartbeat in the codebase is the dashboard SSE keepalive at 25s
 * (src/dashboard.ts). Active gaps are credited up to three missed beats
 * of that cadence; tool spans are credited in full regardless, so long
 * executions never depend on heartbeat events existing.
 */
export const HEARTBEAT_INTERVAL_MS = 25_000;

/** Maximum gap between consecutive persisted events credited as active time. */
export const ACTIVE_GAP_CAP_MS = 3 * HEARTBEAT_INTERVAL_MS;

/** Minimal persisted-event shape active-time derivation reads. */
export interface MeteringEventLike {
  seq?: number;
  type: string;
  ts: string;
  payload?: Record<string, unknown>;
}

/**
 * Active execution time (ms) derived from a session's persisted events in
 * seq order. Tool spans (`tool_call.started`->`tool_call.finished`, and
 * `process.started`->`process.exited`) are credited in full; every other
 * consecutive-event gap is credited up to ACTIVE_GAP_CAP_MS. The credited
 * intervals are unioned, so a tool span inside a capped gap never double
 * counts. Fewer than two usable events means 0 active ms.
 */
export function computeActiveMs(
  events: MeteringEventLike[],
  opts?: { gapCapMs?: number },
): number {
  const cap = opts?.gapCapMs ?? ACTIVE_GAP_CAP_MS;
  const ordered = [...events].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const points: { type: string; at: number; id: string | null }[] = [];
  for (const ev of ordered) {
    const at = Date.parse(ev.ts);
    if (!Number.isFinite(at)) continue;
    const rawId = ev.type === "tool_call.started" || ev.type === "tool_call.finished"
      ? ev.payload?.call_id
      : ev.type === "process.started" || ev.type === "process.exited"
        ? ev.payload?.process_id
        : undefined;
    points.push({ type: ev.type, at, id: typeof rawId === "string" ? rawId : null });
  }
  if (points.length < 2) return 0;

  const intervals: [number, number][] = [];
  // Capped consecutive-event gaps.
  for (let i = 0; i + 1 < points.length; i++) {
    const from = points[i].at;
    const to = points[i + 1].at;
    if (to > from) intervals.push([from, Math.min(to, from + cap)]);
  }
  // Tool/process spans in full, paired FIFO per span kind (keyed when the
  // payload carries an id, anonymous queue otherwise).
  const open = new Map<string, number[]>();
  const keyFor = (p: { type: string; id: string | null }): string =>
    p.type.startsWith("tool_call.") ? `tool:${p.id ?? ""}` : `proc:${p.id ?? ""}`;
  for (const p of points) {
    if (p.type === "tool_call.started" || p.type === "process.started") {
      const key = keyFor(p);
      const queue = open.get(key) ?? [];
      queue.push(p.at);
      open.set(key, queue);
    } else if (p.type === "tool_call.finished" || p.type === "process.exited") {
      const queue = open.get(keyFor(p));
      const startedAt = queue?.shift();
      if (startedAt !== undefined && p.at > startedAt) intervals.push([startedAt, p.at]);
    }
  }
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0];
  for (let i = 1; i < intervals.length; i++) {
    const [start, end] = intervals[i];
    if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  return total + (curEnd - curStart);
}

/** One settled lifetime: one row per session (or verify VM), keyed by (tenant, session, kind). */
export interface MeteringRecord {
  tenantId: string;
  sessionId: string;
  kind: MeteringKind;
  environment: string | null;
  provider: string;
  startedAt: string;
  stoppedAt: string;
  lifetimeMs: number;
  /** Heartbeat-supported active ms; null on rows settled before active metering. */
  activeMs: number | null;
  rateCardVersion: string;
  costMicros: number;
  currency: string;
  source: MeteringSource;
  attribution: PublishAttribution | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate provider prices: finite, integer, >= 0 micros per minute. Throws "config error: ...". */
export function parseProviderPrices(raw: unknown, source: string): Record<string, number> {
  if (!isRecord(raw)) {
    throw new Error(`config error: ${source} must be an object mapping provider names to micro-USD per minute`);
  }
  const out: Record<string, number> = {};
  for (const [provider, price] of Object.entries(raw)) {
    if (typeof price !== "number" || !Number.isFinite(price) || !Number.isInteger(price) || price < 0) {
      throw new Error(`config error: ${source}.${provider} must be a finite integer >= 0 (micro-USD per minute)`);
    }
    out[provider] = price;
  }
  return out;
}

/**
 * Validate a whole rate card (the CAC_RATE_CARD_JSON env override):
 * version non-empty, currency non-empty when present (defaults USD),
 * prices strict. Throws "config error: ...".
 */
export function validateRateCard(raw: unknown, source: string): RateCard {
  if (!isRecord(raw)) throw new Error(`config error: ${source} must be a JSON object rate card`);
  const version = raw.version;
  if (typeof version !== "string" || version.trim() === "") {
    throw new Error(`config error: ${source}.version must be a non-empty string`);
  }
  let currency = "USD";
  if (raw.currency !== undefined) {
    if (typeof raw.currency !== "string" || raw.currency.trim() === "") {
      throw new Error(`config error: ${source}.currency must be a non-empty string`);
    }
    currency = raw.currency;
  }
  return { version, currency, perMinuteMicros: parseProviderPrices(raw.perMinuteMicros, `${source}.perMinuteMicros`) };
}

/**
 * Cost for one billed duration under a card: ceil to whole seconds, then
 * seconds * perMinuteMicros / 60 in integer math. Unknown or unpriced
 * providers cost 0. Callers pass active ms for settled records; the
 * usage ledger passes elapsed hold time for estimates.
 */
export function computeCostMicros(billedMs: number, provider: string, card: RateCard): number {
  const perMinute = card.perMinuteMicros[provider] ?? 0;
  if (perMinute <= 0 || billedMs <= 0) return 0;
  const seconds = Math.ceil(billedMs / 1000);
  return Math.floor((seconds * perMinute) / 60);
}

/** Build the record one settlement writes, pricing it under `card` (the version is cited on the row). */
export function buildMeteringRecord(args: {
  tenantId: string;
  sessionId: string;
  kind: MeteringKind;
  environment: string | null;
  provider: string;
  startedAt: string;
  stoppedAt: string;
  /** Active ms from computeActiveMs; null prices and records as legacy lifetime. */
  activeMs?: number | null;
  source: MeteringSource;
  attribution?: PublishAttribution | null;
  card: RateCard;
}): MeteringRecord {
  const lifetimeMs = Math.max(0, Date.parse(args.stoppedAt) - Date.parse(args.startedAt));
  const activeMs = args.activeMs ?? null;
  return {
    tenantId: args.tenantId,
    sessionId: args.sessionId,
    kind: args.kind,
    environment: args.environment,
    provider: args.provider,
    startedAt: args.startedAt,
    stoppedAt: args.stoppedAt,
    lifetimeMs,
    activeMs,
    rateCardVersion: args.card.version,
    costMicros: computeCostMicros(activeMs ?? lifetimeMs, args.provider, args.card),
    currency: args.card.currency,
    source: args.source,
    attribution: args.attribution ?? null,
  };
}

/** Default usage period: the current UTC calendar month, [from, to). */
export function defaultUsagePeriod(now = new Date()): { from: string; to: string } {
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { from: from.toISOString(), to: to.toISOString() };
}
