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
import { redactSecrets } from "./script-safety.js";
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

/** One zombie session candidate (ENC-999): stale, non-terminal, handle-less. */
export interface ZombieCandidate {
  tenantId: string;
  sessionId: string;
  ageMs: number;
}

/** Outcome of one successful zombie reap (ENC-999 core reap). */
export interface ZombieReapResult {
  destroyedRef: string | null;
  ageMs: number;
}

/** One live session idle past the 7-day checkpoint-stop threshold (CAC-119). */
export interface IdleSweepCandidate {
  tenantId: string;
  sessionId: string;
  idleMs: number;
}

/** Outcome of one idle checkpoint-stop attempt (CAC-119). */
export interface IdleStopOutcome {
  stopped: boolean;
  deferred?: boolean;
  checkpoint_id: string | null;
}

/** One expired session checkpoint eligible for the 30-day expiry pass (CAC-119). */
export interface ExpiredCheckpointEntry {
  tenantId: string;
  checkpointId: string;
  sourceRef: string;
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
  /** ENC-999 zombie enumeration; absent disables the zombie sweep. */
  listZombieCandidates?: (nowMs: number) => ZombieCandidate[] | Promise<ZombieCandidate[]>;
  /** ENC-999 zombie reap core; null means the core re-check skipped the session. */
  reapZombie?: (tenantId: string, sessionId: string, nowMs: number) => Promise<ZombieReapResult | null>;
  /** CAC-119: enumerate live sessions idle past the 7-day threshold. */
  listIdleCandidates?: (nowMs: number) => IdleSweepCandidate[] | Promise<IdleSweepCandidate[]>;
  /** CAC-119: checkpoint-stop one idle live session via Daemon.checkpointStopSession. */
  checkpointStopIdle?: (tenantId: string, sessionId: string) => Promise<IdleStopOutcome>;
  /** CAC-119: enumerate expired session checkpoints (`now >= expires_at`). */
  listExpiredCheckpoints?: (nowMs: number) => ExpiredCheckpointEntry[] | Promise<ExpiredCheckpointEntry[]>;
  /** CAC-119: delete one expired session checkpoint (and its parked source sprite if unused). */
  expireCheckpoint?: (entry: ExpiredCheckpointEntry, nowMs: number) => Promise<boolean>;
  /**
   * CAC-95: sweep one registered session's outbox into custody,
   * called immediately before its orphan VM is destroyed. Absent
   * skips the sweep. A throw skips the destroy this tick so the
   * next tick retries both.
   */
  captureArtifacts?: (tenantId: string, sessionId: string, providerRef: string) => Promise<void>;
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
/**
 * Shared boot-sweep reap loop: destroy each listed VM `shouldSkip`
 * does not keep. `"abort"` stops remaining deletions (fail-closed
 * rechecks); per-VM failures log and continue.
 */
export async function reapListedVms(opts: {
  providerName: string;
  vms: ProviderVmRef[];
  destroyByRef: (providerRef: string) => Promise<void>;
  label: string;
  shouldSkip: (vm: ProviderVmRef) => boolean | "abort" | Promise<boolean | "abort">;
}): Promise<number> {
  let reaped = 0;
  for (const vm of opts.vms) {
    const skip = await opts.shouldSkip(vm);
    if (skip === "abort") break;
    if (skip) continue;
    try {
      await opts.destroyByRef(vm.provider_ref);
      reaped += 1;
      process.stderr.write(
        `[cac] boot sweep: reaped orphaned ${opts.label} (${opts.providerName}: ${vm.label ?? vm.provider_ref})\n`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(
        `[cac] boot sweep: failed to reap ${opts.providerName} ${opts.label} ${vm.provider_ref}: ${msg}\n`,
      );
    }
  }
  return reaped;
}

export interface CheckpointSweepDeps {
  providerName: string;
  listCheckpointVms: () => Promise<ProviderVmRef[]>;
  destroyByRef: (providerRef: string) => Promise<void>;
  referencedSourceRefs: () => Set<string> | Promise<Set<string>>;
  publishActive: () => boolean;
}

/**
 * Reap checkpoint source sprites no fold references. Fail-closed:
 * any referenced-set build error, or a publish becoming active,
 * aborts before further deletions. Publish/reference state is
 * re-checked immediately before each deletion.
 */
export async function sweepOrphanedCheckpointSources(
  deps: CheckpointSweepDeps,
): Promise<{ reapedCheckpointSources: number }> {
  let referenced: Set<string>;
  try {
    referenced = await deps.referencedSourceRefs();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[cac] boot sweep: failed to build referenced checkpoint source set: ${msg}\n`);
    return { reapedCheckpointSources: 0 };
  }
  if (deps.publishActive()) {
    process.stderr.write("[cac] boot sweep: checkpoint source reap skipped while a publish is active\n");
    return { reapedCheckpointSources: 0 };
  }
  let vms: ProviderVmRef[];
  try {
    vms = await deps.listCheckpointVms();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[cac] boot sweep: failed to list ${deps.providerName} checkpoint source sprites: ${msg}\n`);
    return { reapedCheckpointSources: 0 };
  }
  const reaped = await reapListedVms({
    providerName: deps.providerName,
    vms,
    destroyByRef: deps.destroyByRef,
    label: "checkpoint source sprite",
    shouldSkip: async (vm) => {
      if (deps.publishActive()) {
        process.stderr.write("[cac] boot sweep: checkpoint source reap aborted while a publish is active\n");
        return "abort";
      }
      try {
        referenced = await deps.referencedSourceRefs();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[cac] boot sweep: failed to rebuild referenced checkpoint source set: ${msg}\n`);
        return "abort";
      }
      if (deps.publishActive()) {
        process.stderr.write("[cac] boot sweep: checkpoint source reap aborted while a publish is active\n");
        return "abort";
      }
      return referenced.has(vm.provider_ref);
    },
  });
  return { reapedCheckpointSources: reaped };
}

/** One recorded reap in the status ring (ENC-1005 admin surface). */
export interface RecentReap {
  name: string;
  tenant_id: string | null;
  session_id: string | null;
  reaped_at: string;
}

/** One recorded zombie reap in its own status ring (ENC-999). */
export interface RecentZombieReap {
  tenant_id: string | null;
  session_id: string;
  sprite_name: string | null;
  age_ms: number;
  reaped_at: string;
}

/** One reconciliation tick result: sprite reaps, zombie reaps, idle stops, checkpoint expiries. */
export interface ReconcileResult {
  reaped: number;
  candidates: number;
  zombieReaped: number;
  idleStopped: number;
  idleDeferred: number;
  checkpointsExpired: number;
}

const RECENT_REAPS_CAP = 50;

export class SpriteReconciler {
  private readonly deps: SpriteReconcilerDeps;
  private inflightRun: Promise<ReconcileResult> | null = null;
  /** Sprite name -> daemon-observed first-seen time (ms), for grace. In memory only. */
  private firstSeen = new Map<string, number>();
  private lastRunAt: string | null = null;
  private lastReaped = 0;
  /** Newest first. Sprite reaps only; zombie reaps keep a separate ring. */
  private recentReaps: RecentReap[] = [];
  private zombieReapedTotal = 0;
  /** Newest first. ENC-999 zombie reaps (separate from the sprite ring above). */
  private recentZombieReaps: RecentZombieReap[] = [];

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

  /** Whether the ENC-999 zombie sweep is wired and enabled. */
  get zombieEnabled(): boolean {
    return this.deps.enabled && !!this.deps.listZombieCandidates && !!this.deps.reapZombie;
  }

  get inflight(): Promise<ReconcileResult> | null {
    return this.inflightRun;
  }

  async reconcileOnce(): Promise<ReconcileResult> {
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
    zombie_sessions_reaped: number;
    recent_zombie_reaps: RecentZombieReap[];
  } {
    return {
      last_run_at: this.lastRunAt,
      last_reaped: this.lastReaped,
      inflight: this.inflightRun !== null,
      candidates: this.firstSeen.size,
      recent_reaps: [...this.recentReaps],
      zombie_sessions_reaped: this.zombieReapedTotal,
      recent_zombie_reaps: [...this.recentZombieReaps],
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

  private async runReconcile(): Promise<ReconcileResult> {
    // ENC-999 zombie sweep first, on the same tick and code path as the
    // sprite sweep below. It runs even when no Sprites provider is
    // armed: a zombie session needs a terminal event and metering
    // settlement whether or not a sprite exists to destroy.
    let zombieReaped = 0;
    if (this.zombieEnabled) {
      const listZombieCandidates = this.deps.listZombieCandidates!;
      const reapZombie = this.deps.reapZombie!;
      const zombieNow = this.deps.now();
      let candidates: ZombieCandidate[] = [];
      try {
        candidates = await listZombieCandidates(zombieNow);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[cac] sprite reconciler: zombie candidate listing failed: ${msg}\n`);
      }
      for (const candidate of candidates) {
        try {
          const reaped = await reapZombie(candidate.tenantId, candidate.sessionId, zombieNow);
          if (!reaped) continue;
          zombieReaped += 1;
          this.zombieReapedTotal += 1;
          this.recentZombieReaps.unshift({
            tenant_id: candidate.tenantId,
            session_id: candidate.sessionId,
            sprite_name: reaped.destroyedRef,
            age_ms: reaped.ageMs,
            reaped_at: new Date(zombieNow).toISOString(),
          });
          if (this.recentZombieReaps.length > RECENT_REAPS_CAP) {
            this.recentZombieReaps.length = RECENT_REAPS_CAP;
          }
          const ageHours = Math.round(reaped.ageMs / (60 * 60 * 1000));
          process.stderr.write(
            `[cac] sprite reconciler: reaped zombie session ${candidate.sessionId} (tenant ${candidate.tenantId}, age ${ageHours}h, sprite ${reaped.destroyedRef ?? "none"})\n`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(
            `[cac] sprite reconciler: zombie reap failed for session ${candidate.sessionId} (tenant ${candidate.tenantId}): ${msg}\n`,
          );
        }
      }
    }

    // CAC-119 Pass 1: 7-day idle checkpoint-stop sweep (live sessions only;
    // only deferral is an in-flight turn). Failed captures leave the sprite
    // alive and retry on the next tick.
    let idleStopped = 0;
    let idleDeferred = 0;
    if (this.deps.enabled && this.deps.listIdleCandidates && this.deps.checkpointStopIdle) {
      const idleNow = this.deps.now();
      let idleCandidates: IdleSweepCandidate[] = [];
      try {
        idleCandidates = await this.deps.listIdleCandidates(idleNow);
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
        process.stderr.write(`[cac] sprite reconciler: idle candidate listing failed: ${msg}\n`);
      }
      for (const candidate of idleCandidates) {
        try {
          const outcome = await this.deps.checkpointStopIdle(candidate.tenantId, candidate.sessionId);
          if (outcome.deferred) {
            idleDeferred += 1;
            process.stderr.write(
              `[cac] sprite reconciler: deferred idle checkpoint-stop for session ${candidate.sessionId} (in-flight turn)\n`,
            );
            continue;
          }
          if (outcome.stopped) {
            idleStopped += 1;
            process.stderr.write(
              `[cac] sprite reconciler: checkpoint-stopped idle session ${candidate.sessionId} (tenant ${candidate.tenantId}, checkpoint ${outcome.checkpoint_id ?? "none"})\n`,
            );
          }
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
          process.stderr.write(
            `[cac] sprite reconciler: idle checkpoint-stop failed for session ${candidate.sessionId} (tenant ${candidate.tenantId}): ${msg}\n`,
          );
        }
      }
    }

    // CAC-119 Pass 2: 30-day checkpoint expiry pass (deletes parked source
    // sprite when no active checkpoints remain, or wakes + deletes the single
    // expired checkpoint when shared).
    let checkpointsExpired = 0;
    if (this.deps.enabled && this.deps.listExpiredCheckpoints && this.deps.expireCheckpoint) {
      const expiryNow = this.deps.now();
      let expired: ExpiredCheckpointEntry[] = [];
      try {
        expired = await this.deps.listExpiredCheckpoints(expiryNow);
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
        process.stderr.write(`[cac] sprite reconciler: expired checkpoint listing failed: ${msg}\n`);
      }
      for (const entry of expired) {
        try {
          const removed = await this.deps.expireCheckpoint(entry, expiryNow);
          if (removed) {
            checkpointsExpired += 1;
            process.stderr.write(
              `[cac] sprite reconciler: expired checkpoint ${entry.checkpointId} (tenant ${entry.tenantId}, source ${entry.sourceRef})\n`,
            );
          }
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
          process.stderr.write(
            `[cac] sprite reconciler: failed to expire checkpoint ${entry.checkpointId} (tenant ${entry.tenantId}): ${msg}\n`,
          );
        }
      }
    }

    const provider = this.armedProvider();
    if (!provider) {
      return {
        reaped: 0,
        candidates: this.firstSeen.size,
        zombieReaped,
        idleStopped,
        idleDeferred,
        checkpointsExpired,
      };
    }
    let sprites;
    try {
      sprites = await provider.listSessionVms();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] sprite reconciler: failed to list sprites: ${msg}\n`);
      return {
        reaped: 0,
        candidates: this.firstSeen.size,
        zombieReaped,
        idleStopped,
        idleDeferred,
        checkpointsExpired,
      };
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
      // CAC-95: a registered session's outbox sweeps into custody
      // before its VM dies here. A hook failure keeps the sprite
      // for the next tick instead of destroying custody with it.
      // Artifacts-only here: no settle diff is taken at this site.
      if (found.sessionId && this.deps.captureArtifacts) {
        try {
          await this.deps.captureArtifacts(found.tenantId, found.sessionId, name);
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
          process.stderr.write(
            `[cac] sprite reconciler: session artifact capture failed (session ${found.sessionId}) (${name}): ${msg}\n`,
          );
          continue;
        }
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
    return {
      reaped,
      candidates: this.firstSeen.size,
      zombieReaped,
      idleStopped,
      idleDeferred,
      checkpointsExpired,
    };
  }
}
