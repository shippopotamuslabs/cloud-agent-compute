// Usage metering (ENC-810): versioned rate card + settlement records.
// Money is integer micro-USD; cost prorates per second (ceil lifetime
// to seconds, then seconds * perMinuteMicros / 60, integer math).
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
 * Cost for one lifetime under a card: ceil to whole seconds, then
 * seconds * perMinuteMicros / 60 in integer math. Unknown or unpriced
 * providers cost 0.
 */
export function computeCostMicros(lifetimeMs: number, provider: string, card: RateCard): number {
  const perMinute = card.perMinuteMicros[provider] ?? 0;
  if (perMinute <= 0 || lifetimeMs <= 0) return 0;
  const seconds = Math.ceil(lifetimeMs / 1000);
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
  source: MeteringSource;
  attribution?: PublishAttribution | null;
  card: RateCard;
}): MeteringRecord {
  const lifetimeMs = Math.max(0, Date.parse(args.stoppedAt) - Date.parse(args.startedAt));
  return {
    tenantId: args.tenantId,
    sessionId: args.sessionId,
    kind: args.kind,
    environment: args.environment,
    provider: args.provider,
    startedAt: args.startedAt,
    stoppedAt: args.stoppedAt,
    lifetimeMs,
    rateCardVersion: args.card.version,
    costMicros: computeCostMicros(lifetimeMs, args.provider, args.card),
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
