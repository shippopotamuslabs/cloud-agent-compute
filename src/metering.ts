// Usage metering (ENC-810): versioned rate card + settlement records.
// Money is integer micro-USD; cost prorates per second (ceil active ms
// to seconds, then seconds * perMinuteMicros / 60, integer math). The
// billed duration is active time (ENC-1140); wall-clock lifetimeMs stays
// on the record for display and history.
// Unknown/unpriced providers cost 0 and are still recorded. The
// default card prices everything at zero: real minutes at cost 0
// means "unconfigured", never "free compute".

import type { SessionEvent, UsageWindowBasis } from "./types.js";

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
 * Maximum gap between consecutive persisted events credited as active
 * time. This is a metering pricing policy, independent of any transport
 * cadence: a 75s gap absorbs brief pauses (roughly three missed 25s
 * heartbeat beats), while longer idle or suspended stretches credit
 * only the cap. Tool spans are credited in full regardless, so long
 * executions never depend on heartbeat events existing.
 */
export const ACTIVE_GAP_CAP_MS = 75_000;

/** Minimal persisted-event shape active-time derivation reads, derived from the canonical event type. */
export type MeteringEvent = Pick<SessionEvent, "seq" | "type" | "ts" | "payload">;

/** Canonical in types.ts beside AdminUsageSummary; re-exported here for existing metering consumers. */
export type { UsageWindowBasis } from "./types.js";

/** Session-kind counts shared by every usage aggregate (ENC-1143). */
export interface KindCounts {
  sessions: number;
  setupSessions: number;
  verifyRuns: number;
}

/** Increment the count for one record kind in a usage aggregate. */
export function bumpKindCounts(counts: KindCounts, kind: MeteringKind): void {
  if (kind === "session") counts.sessions += 1;
  else if (kind === "setup") counts.setupSessions += 1;
  else counts.verifyRuns += 1;
}

/**
 * Metered usage aggregates (ENC-1143): records that carry `activeMs`
 * (settled after active metering landed). These totals alone feed
 * Active Minutes and Est. Cost; legacy records never enter them.
 */
export interface UsageTotals extends KindCounts {
  lifetimeMs: number;
  activeMs: number;
  /** Wall-clock lifetime minutes of the metered records. */
  minutes: number;
  activeMinutes: number;
  costMicros: number;
}

/**
 * Legacy pre-metering aggregates (ENC-1143): records settled before
 * active metering carry no `activeMs` (NULL rows). They are reported
 * apart from the metered totals, at their wall-clock lifetime and the
 * cost cited when they settled; nothing is recomputed for them.
 */
export interface LegacyUsageTotals extends KindCounts {
  lifetimeMs: number;
  /** Wall-clock minutes (lifetimeMs / 60000). */
  minutes: number;
  costMicros: number;
}

export interface UsageProviderRow {
  provider: string;
  sessions: number;
  lifetimeMs: number;
  activeMs: number;
  costMicros: number;
}

/**
 * One rate card's metered portion (ENC-1143), grouped by the version
 * and currency cited on each record. Per-card values sum exactly to the metered
 * totals, including $0 cards (minutes at cost 0). Cost is the settled
 * sum as stored; it is never repriced from minutes and a card rate.
 */
export interface UsageRateCardRow extends KindCounts {
  rateCardVersion: string;
  currency: string;
  activeMs: number;
  activeMinutes: number;
  costMicros: number;
}

export interface UsageSummary {
  /** Metered totals only (records carrying activeMs). */
  totals: UsageTotals;
  /** Legacy pre-metering totals only (records with no activeMs). */
  legacy: LegacyUsageTotals;
  /** Metered rows by provider (feeds the same Active/Cost display as totals). */
  byProvider: UsageProviderRow[];
  /** Metered rows by cited rate-card version and currency; sums to `totals`. */
  byRateCard: UsageRateCardRow[];
  /** The timestamp column that selected this period's records. */
  windowBasis: UsageWindowBasis;
}

/** One tenant's usage payload (ENC-1143): tenant, period, and the current card, plus the aggregates. */
export type TenantUsage = {
  tenantId: string;
  period: { from: string; to: string };
  rateCardVersion: string;
  currency: string;
} & UsageSummary;

/** Wall-clock lifetime between two ISO timestamps, floored at 0. */
export function lifetimeMsBetween(startedAt: string, stoppedAt: string): number {
  return Math.max(0, Date.parse(stoppedAt) - Date.parse(startedAt));
}

function clampToLifetime(activeMs: number, lifetimeMs: number): number {
  return Math.min(Math.max(0, activeMs), lifetimeMs);
}

/**
 * The one effective-active-ms fallback: a row's stored active ms, or its
 * wall-clock lifetime when active metering did not record one (legacy
 * NULL rows), clamped to [0, lifetimeMs] so publisher clock skew or
 * forged timestamps can never bill past the lifetime window.
 */
export function effectiveActiveMs(rec: { activeMs: number | null; lifetimeMs: number }): number {
  return clampToLifetime(rec.activeMs ?? rec.lifetimeMs, rec.lifetimeMs);
}

/**
 * Settlement active ms for one lifetime. With no usable event log (no
 * events at all, or fewer than two events with parseable timestamps in
 * the lifetime window) the wall-clock lifetime stands, matching the
 * legacy pricing those rows would have carried; otherwise active time
 * derived from the log, clamped to the lifetime window.
 */
export function settlementActiveMs(
  events: MeteringEvent[] | null,
  startedAt: string,
  stoppedAt: string,
): number {
  const lifetimeMs = lifetimeMsBetween(startedAt, stoppedAt);
  if (!events || events.length === 0) return lifetimeMs;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(stoppedAt);
  const usable = events.filter((ev) => {
    const at = Date.parse(ev.ts);
    return Number.isFinite(at) && at >= startMs && at <= endMs;
  });
  if (usable.length < 2) return lifetimeMs;
  return clampToLifetime(computeActiveMs(events, { bounds: { startMs, endMs } }), lifetimeMs);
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
  events: MeteringEvent[],
  opts?: { gapCapMs?: number; bounds?: { startMs: number; endMs: number } },
): number {
  const cap = opts?.gapCapMs ?? ACTIVE_GAP_CAP_MS;
  // Defensive ordering: the production caller passes seq-ordered store
  // output, but direct callers (tests, future seams) may not.
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const points: { type: string; at: number; id: string | null }[] = [];
  for (const ev of ordered) {
    const at = Date.parse(ev.ts);
    if (!Number.isFinite(at)) continue;
    if (opts?.bounds && (at < opts.bounds.startMs || at > opts.bounds.endMs)) continue;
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

/**
 * Aggregate already-fetched metering records into a usage summary
 * (ENC-1143): metered rows (activeMs present) feed totals, byProvider,
 * and byRateCard; legacy rows (activeMs null) feed legacy only. Each
 * row sums at the cost it cited when it settled. Callers fetch a
 * window once and reuse the same array for any record-set comparison.
 */
export function summarizeMeteringRecords(
  records: readonly MeteringRecord[],
  windowBasis: UsageWindowBasis = "started_at",
): UsageSummary {
  const totals: UsageTotals = { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, activeMs: 0, minutes: 0, activeMinutes: 0, costMicros: 0 };
  const legacy: LegacyUsageTotals = { sessions: 0, setupSessions: 0, verifyRuns: 0, lifetimeMs: 0, minutes: 0, costMicros: 0 };
  const byProvider = new Map<string, UsageProviderRow>();
  const byRateCard = new Map<string, UsageRateCardRow>();
  for (const rec of records) {
    if (rec.activeMs === null) {
      bumpKindCounts(legacy, rec.kind);
      legacy.lifetimeMs += rec.lifetimeMs;
      legacy.costMicros += rec.costMicros;
      continue;
    }
    bumpKindCounts(totals, rec.kind);
    totals.lifetimeMs += rec.lifetimeMs;
    // Metered rows bill at their stored active ms (clamped to the
    // lifetime window); the legacy lifetime fallback no longer applies
    // to any aggregate here (ENC-1143).
    const effActiveMs = effectiveActiveMs(rec);
    totals.activeMs += effActiveMs;
    totals.costMicros += rec.costMicros;
    const agg = byProvider.get(rec.provider) ?? { provider: rec.provider, sessions: 0, lifetimeMs: 0, activeMs: 0, costMicros: 0 };
    agg.sessions += 1;
    agg.lifetimeMs += rec.lifetimeMs;
    agg.activeMs += effActiveMs;
    agg.costMicros += rec.costMicros;
    byProvider.set(rec.provider, agg);
    const cardKey = `${rec.rateCardVersion}\0${rec.currency}`;
    const card = byRateCard.get(cardKey) ?? {
      rateCardVersion: rec.rateCardVersion,
      currency: rec.currency,
      sessions: 0,
      setupSessions: 0,
      verifyRuns: 0,
      activeMs: 0,
      activeMinutes: 0,
      costMicros: 0,
    };
    bumpKindCounts(card, rec.kind);
    card.activeMs += effActiveMs;
    card.costMicros += rec.costMicros;
    byRateCard.set(cardKey, card);
  }
  totals.minutes = totals.lifetimeMs / 60_000;
  totals.activeMinutes = totals.activeMs / 60_000;
  legacy.minutes = legacy.lifetimeMs / 60_000;
  const rateCardRows = [...byRateCard.values()].sort(
    (a, b) => a.rateCardVersion.localeCompare(b.rateCardVersion) || a.currency.localeCompare(b.currency),
  );
  for (const row of rateCardRows) row.activeMinutes = row.activeMs / 60_000;
  return {
    totals,
    legacy,
    byProvider: [...byProvider.values()].sort((a, b) => a.provider.localeCompare(b.provider)),
    byRateCard: rateCardRows,
    windowBasis,
  };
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
  const lifetimeMs = lifetimeMsBetween(args.startedAt, args.stoppedAt);
  const activeMs = args.activeMs == null ? null : clampToLifetime(args.activeMs, lifetimeMs);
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
    costMicros: computeCostMicros(effectiveActiveMs({ activeMs, lifetimeMs }), args.provider, args.card),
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
