// Sprite orphan reconciler (ENC-809): reaps session-scheme Sprites VMs
// whose sessions are dead, mirroring github-installations.ts /
// mcp-tokens.ts with the Daemon keeping thin delegating methods, the
// timer arming in start(), and clear+await in shutdown().

import type { ProviderVmRef } from "./providers/index.js";
import {
  legacyTenantSegment,
  parseSessionSpriteName,
  tenantNameSegment,
} from "./providers/sprites.js";
import type { EventStore } from "./store.js";

/** One dead session settled by a sprite reap (ENC-811 seam; shape only in ENC-809). */
export interface DeadSessionSettlement {
  tenantId: string | null;
  sessionId: string | null;
  providerRef: string;
  reason: "registered-dead-session" | "orphaned-sprite";
  reapedAt: string;
}

export type DeadSessionSettledObserver = (settlement: DeadSessionSettlement) => void | Promise<void>;

export type SpriteReconcilerStore = Pick<EventStore, "listSessionProviderRefs" | "listTenants">;

/** Narrowed provider surface the reconciler needs (list + destroy by ref). */
export interface SpriteReconcilerProvider {
  listSessionVms(): Promise<ProviderVmRef[]>;
  destroyByRef(providerRef: string): Promise<void>;
}

export interface SpriteReconcilerDeps {
  store: SpriteReconcilerStore;
  /** Sprites-scoped provider accessor; null when unavailable or uncapable. */
  provider: () => SpriteReconcilerProvider | null;
  /** Provider name passed once (store rows are keyed by it). */
  providerName: string;
  /** Owner (operator) tenant id; reaping attribution also learns from the store and live sessions. */
  ownerTenantId: string;
  /** Provider refs that must never be reaped (in-memory live sessions plus active publishes). */
  liveRefs: () => Set<string>;
  /** Tenant ids with in-memory live sessions (attribution learning only). */
  liveTenants: () => Iterable<string>;
  now: () => number;
  graceMs: number;
  enabled: boolean;
  onSettled?: DeadSessionSettledObserver;
}

type SessionRefRow = { tenantId: string; sessionId: string };

/**
 * Provider-ref -> session attribution map built from registry rows:
 * the one builder shared by the reconciler's sessionRefMap and the
 * daemon's sprite-quota holder attribution, so both read the registry
 * the same way. Later rows win on a duplicate provider_ref.
 */
export function buildSessionRefMap(
  rows: readonly { tenant_id: string; session_id: string; provider_ref: string }[],
): Map<string, SessionRefRow> {
  const refMap = new Map<string, SessionRefRow>();
  for (const row of rows) {
    refMap.set(row.provider_ref, { tenantId: row.tenant_id, sessionId: row.session_id });
  }
  return refMap;
}

/**
 * Sprite-orphan reconciliation tick (ENC-809), overlap-guarded.
 *
 * Safety argument: a sprite is deleted only when, at the moment just
 * before DELETE, its provider_ref is absent from liveRefs() (in-memory
 * live sessions ∪ active publishes, recomputed fresh immediately
 * before the delete), it has been continuously listed for at least the
 * grace period since first observed, and it is attributable to a known
 * tenant either by an exact registry provider_ref row (also re-read
 * fresh immediately before DELETE) or by its name segment. Name/segment
 * attribution decides only "is it ours?" and labels logs/hooks;
 * protection is by provider-ref identity alone, so a live sprite is
 * never reaped even if two tenants' names collide. Because first-seen
 * is in memory, a fresh boot reaps nothing until grace after first
 * observation.
 *
 * Single-daemon assumption: exactly one daemon owns this store and
 * this Sprites org scope. A second daemon sharing either would see
 * the first daemon's live sprites as orphans after grace.
 */
/** One recorded reap in the status ring (ENC-1005 admin surface). */
export interface RecentReap {
  name: string;
  tenant_id: string | null;
  session_id: string | null;
  reaped_at: string;
}

const RECENT_REAPS_CAP = 50;

export class SpriteReconciler {
  private readonly deps: SpriteReconcilerDeps;
  private inflightRun: Promise<{ reaped: number; candidates: number }> | null = null;
  /** Sprite name -> daemon-observed first-seen time (ms), for grace. In memory only. */
  private firstSeen = new Map<string, number>();
  private lastRunAt: string | null = null;
  private lastReaped = 0;
  /** Newest first. ENC-999 zombie reaps fold into this same log later. */
  private recentReaps: RecentReap[] = [];

  constructor(deps: SpriteReconcilerDeps) {
    this.deps = deps;
  }

  /** The narrowed provider when enabled and capable; null otherwise. */
  armedProvider(): SpriteReconcilerProvider | null {
    if (!this.deps.enabled) return null;
    return this.deps.provider();
  }

  get candidateCount(): number {
    return this.firstSeen.size;
  }

  get inflight(): Promise<{ reaped: number; candidates: number }> | null {
    return this.inflightRun;
  }

  async reconcileOnce(): Promise<{ reaped: number; candidates: number }> {
    if (this.inflightRun) return this.inflightRun;
    this.inflightRun = this.runReconcile()
      .then((result) => {
        this.lastRunAt = new Date(this.deps.now()).toISOString();
        this.lastReaped = result.reaped;
        return result;
      })
      .finally(() => {
        this.inflightRun = null;
      });
    return this.inflightRun;
  }

  /** Read-only status for the ENC-1005 admin surface. In memory only. */
  getStatus(): {
    last_run_at: string | null;
    last_reaped: number;
    inflight: boolean;
    candidates: number;
    recent_reaps: RecentReap[];
  } {
    return {
      last_run_at: this.lastRunAt,
      last_reaped: this.lastReaped,
      inflight: this.inflightRun !== null,
      candidates: this.firstSeen.size,
      recent_reaps: [...this.recentReaps],
    };
  }

  /** Provider-ref -> session attribution map, built from one registry read. */
  private sessionRefMap(): Map<string, SessionRefRow> {
    return buildSessionRefMap(this.deps.store.listSessionProviderRefs(this.deps.providerName));
  }

  /**
   * ENC-811 seam: report one settled dead session after its sprite was
   * reaped. A throwing (or rejecting) observer is swallowed and logged,
   * and never changes the reap outcome.
   */
  private async notifySettled(settlement: DeadSessionSettlement): Promise<void> {
    this.recentReaps.unshift({
      name: settlement.providerRef,
      tenant_id: settlement.tenantId,
      session_id: settlement.sessionId,
      reaped_at: settlement.reapedAt,
    });
    if (this.recentReaps.length > RECENT_REAPS_CAP) this.recentReaps.length = RECENT_REAPS_CAP;
    if (!this.deps.onSettled) return;
    try {
      await this.deps.onSettled(settlement);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[cac] dead-session settlement observer failed (${settlement.providerRef}): ${msg}\n`,
      );
    }
  }

  private async runReconcile(): Promise<{ reaped: number; candidates: number }> {
    const provider = this.armedProvider();
    if (!provider) return { reaped: 0, candidates: this.firstSeen.size };
    let sprites;
    try {
      sprites = await provider.listSessionVms();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] sprite reconciler: failed to list sprites: ${msg}\n`);
      return { reaped: 0, candidates: this.firstSeen.size };
    }

    const now = this.deps.now();
    // One live-refs snapshot for candidate filtering at tick start. The
    // pre-DELETE re-check below recomputes live refs FRESH; never reuse
    // this snapshot there (that re-check is the safety core).
    const liveAtTickStart = this.deps.liveRefs();
    const refMap = this.sessionRefMap();
    const knownTenants = new Set<string>([this.deps.ownerTenantId, ...this.deps.store.listTenants()]);
    for (const { tenantId } of refMap.values()) knownTenants.add(tenantId);
    for (const tenantId of this.deps.liveTenants()) knownTenants.add(tenantId);
    const newSegmentTenant = new Map<string, string>();
    const legacySegmentTenant = new Map<string, string>();
    for (const tenantId of knownTenants) {
      const newSegment = tenantNameSegment(tenantId);
      if (!newSegmentTenant.has(newSegment)) newSegmentTenant.set(newSegment, tenantId);
      const legacySegment = legacyTenantSegment(tenantId);
      if (legacySegment && !legacySegmentTenant.has(legacySegment)) {
        legacySegmentTenant.set(legacySegment, tenantId);
      }
    }
    const attribute = (
      name: string,
      refs: Map<string, SessionRefRow>,
    ): { tenantId: string; sessionId: string | null } | null => {
      const registered = refs.get(name);
      if (registered) return { tenantId: registered.tenantId, sessionId: registered.sessionId };
      const parsed = parseSessionSpriteName(name);
      if (!parsed) return null;
      const tenantId =
        parsed.scheme === "new"
          ? newSegmentTenant.get(parsed.segment)
          : legacySegmentTenant.get(parsed.segment);
      return tenantId ? { tenantId, sessionId: null } : null;
    };

    const listed = new Set<string>();
    let reaped = 0;
    for (const sprite of sprites) {
      const name = sprite.provider_ref;
      listed.add(name);
      if (liveAtTickStart.has(name)) {
        this.firstSeen.delete(name);
        continue;
      }
      if (!attribute(name, refMap)) {
        this.firstSeen.delete(name);
        continue;
      }
      if (!this.firstSeen.has(name)) this.firstSeen.set(name, now);
      if (now - this.firstSeen.get(name)! < this.deps.graceMs) continue;
      // Re-check protection immediately before DELETE, with fresh
      // attribution (a session may have registered since first-seen).
      // SAFETY CORE: live refs are recomputed fresh here — never the
      // tick-start snapshot — and the registry is re-read fresh.
      if (this.deps.liveRefs().has(name)) {
        this.firstSeen.delete(name);
        continue;
      }
      const found = attribute(name, this.sessionRefMap());
      if (!found) {
        this.firstSeen.delete(name);
        continue;
      }
      try {
        await provider.destroyByRef(name);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("HTTP 404")) {
          this.firstSeen.delete(name);
          process.stderr.write(`[cac] sprite reconciler: sprite ${name} already gone (HTTP 404)\n`);
          continue;
        }
        process.stderr.write(`[cac] sprite reconciler: failed to reap sprite ${name}: ${msg}\n`);
        continue;
      }
      this.firstSeen.delete(name);
      reaped += 1;
      process.stderr.write(
        `[cac] sprite reconciler: reaped orphaned sprite ${name} (tenant ${found.tenantId ?? "unknown"}, session ${found.sessionId ?? "none"})\n`,
      );
      await this.notifySettled({
        tenantId: found.tenantId,
        sessionId: found.sessionId,
        providerRef: name,
        reason: found.sessionId ? "registered-dead-session" : "orphaned-sprite",
        reapedAt: new Date(now).toISOString(),
      });
    }
    for (const name of [...this.firstSeen.keys()]) {
      if (!listed.has(name)) this.firstSeen.delete(name);
    }
    return { reaped, candidates: this.firstSeen.size };
  }
}
