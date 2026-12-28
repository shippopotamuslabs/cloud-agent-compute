// Compute providers. The daemon only ever sees this interface; swapping
// local <-> sprites (or a future provider) changes nothing above it.

import type { ExecChannel } from "../channel.js";

export interface BootstrapFile {
  /** Absolute guest path for the bootstrap file (e.g. /tmp/.cac-bootstrap-<nonce>.sh). */
  path: string;
  content: string;
  /** Octal mode string; providers canonicalize it through normalizeBootstrapMode. */
  mode?: string;
}

/**
 * The one canonical reading of BootstrapFile.mode: a 3–4 digit octal
 * string stands, anything else (including undefined) becomes "0700".
 * Every provider consumes this result, so an invalid mode lands the
 * same way on all of them.
 */
export function normalizeBootstrapMode(mode: string | undefined): string {
  return mode !== undefined && /^[0-7]{3,4}$/.test(mode) ? mode : "0700";
}

export type SessionPurpose = "session" | "verify" | "checkpoint";

export interface SessionSpec {
  tenant_id: string;
  session_id: string;
  environment: string;
  project: string;
  /** Distinguishes ordinary sessions from disposable clean-room verification VMs. */
  purpose?: SessionPurpose;
  /** Optional files staged at VM creation (e.g. Fly Machines config.files). */
  bootstrapFiles?: BootstrapFile[];
  /** Create the session outbox directory inside workdir when provisioning (CAC-94). Omitted/false for verify/checkpoint/repo-clone-first sessions. */
  prepareOutbox?: boolean;
}

/** One provider VM reference at the provider boundary (listing results). */
export interface ProviderVmRef {
  provider_ref: string;
  label?: string;
}

/** Verification VM listed for boot-time orphan reaping. Same boundary shape. */
export type OrphanVerifyVm = ProviderVmRef;

/** Session-scheme VM listed for orphan reconciliation. Same boundary shape. */
export type ManagedSprite = ProviderVmRef;

export interface ProviderSession {
  /** Provider-side reference (local: workdir path; sprites: sprite name; fly-machines: machine id). */
  provider_ref: string;
  channel: ExecChannel;
  /** True when bootstrapFiles from SessionSpec were delivered natively at VM creation. */
  bootstrapFilesDelivered?: boolean;
}

export type BootstrapExecutionStrategy = "detached" | "attached";

/** Options for creating a checkpoint on a source VM. */
export interface CreateCheckpointOpts {
  id?: string;
  comment?: string;
}

/** Source VM and checkpoint a new session VM is forked from. */
export interface CheckpointSource {
  source_ref: string;
  checkpoint_id: string;
}

/**
 * A provider failure that must never degrade to a fallback path
 * (ENC-1123). Checkpoint restore is the current user: when a provider
 * throws a ProviderFatalError from createSessionFromCheckpoint, the
 * daemon fails the session create with that error instead of falling
 * back to script replay. The failure is a misconfiguration with a
 * named fix, and a silent retry lands in the same place. Providers
 * subclass this for their own fatal classes; the daemon checks only
 * this generic contract, never a provider-concrete type.
 */
export class ProviderFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderFatalError";
  }
}

export function isProviderFatalError(err: unknown): boolean {
  return err instanceof ProviderFatalError;
}

export interface ComputeProvider {
  readonly name: string;
  /** How clean-room bootstrap scripts execute on this provider (default: "detached"). */
  readonly bootstrapStrategy?: BootstrapExecutionStrategy;
  /** True when detached background processes need a daemon-held keepalive exec to receive CPU. */
  readonly requiresBackgroundKeepalive?: boolean;
  /** False when the provider cannot be used right now (e.g. no credentials). */
  available(): boolean;
  /** Human-readable reason when unavailable. */
  unavailableReason(): string | null;
  createSession(spec: SessionSpec): Promise<ProviderSession>;
  destroySession(session: ProviderSession): Promise<void>;
  /**
   * Deliver a bootstrap file (such as an approved environment setup script)
   * into a provisioned session VM and return the guest path where it was placed.
   */
  writeBootstrapFile(session: ProviderSession, file: BootstrapFile): Promise<string>;
  /**
   * List session-scheme VMs (verify-scheme VMs excluded; new and legacy
   * session naming schemes both matched) for orphan reconciliation.
   */
  listSessionVms?(): Promise<ProviderVmRef[]>;
  /**
   * List provider VMs marked as verification VMs for a tenant (for boot-time
   * orphan reaping). Tenancy proof is provider-specific: an exact tenant
   * metadata match where the provider supports metadata, a join against
   * daemon-recorded verification session ids for the tenant where it does
   * not (name matching is candidacy only, never proof), a tenant-scoped
   * path locally. `recordedVerifySessionIds` carries the daemon's persisted
   * verify session ids for the tenant; metadata and path providers ignore
   * both record sets.
   *
   * `otherTenantsRecordedVerifySessionIds` carries the same persisted ids
   * keyed by every other boot tenant. Name-join providers use it for one
   * thing: suppressing the unrecorded warning for a sprite recorded under
   * another tenant, since a shared legacy segment can make that sprite
   * carry this tenant's prefix. The daemon always passes it (an empty map
   * states that no other tenant holds a record). Omitting it keeps the
   * older legacy-silent warning behavior: new-scheme prefix matches still
   * warn, legacy prefix matches stay silent until the caller supplies
   * cross-tenant records. Listing stays scoped to the swept tenant either
   * way.
   */
  listVerificationVms?(
    tenantId: string,
    recordedVerifySessionIds?: ReadonlySet<string>,
    otherTenantsRecordedVerifySessionIds?: ReadonlyMap<string, ReadonlySet<string>>,
  ): Promise<ProviderVmRef[]>;
  /**
   * List retained checkpoint source VMs org-wide (for sprite-quota
   * counting and the boot-time orphan checkpoint sweep). Each such VM
   * holds a billed slot, so the listing is not tenant-scoped.
   */
  listCheckpointVms?(): Promise<ProviderVmRef[]>;
  /**
   * Single-fetch classified listing for quota reads: one underlying
   * provider listing partitioned into session and checkpoint VMs.
   * Providers without it fall back to the separate listings above.
   */
  listQuotaVms?(): Promise<{ sessions: ProviderVmRef[]; checkpoints: ProviderVmRef[] }>;
  /** Destroy a verification VM directly by its provider_ref (used by boot-time orphan reaping). */
  destroyByRef?(providerRef: string): Promise<void>;
  /**
   * Rebuild an exec channel for a stored provider_ref without creating
   * a VM (ENC-1013 settle capture on non-live sessions: reap and
   * restart-reconcile capture a diff through this channel before the
   * VM is destroyed). Returns null when the provider cannot rebuild.
   * `workdir` is the session's stored workdir and is only meaningful
   * for filesystem-backed providers (LocalProvider rebuilds its exec
   * channel at that path); remote providers identify the VM by
   * providerRef alone and ignore it.
   */
  channelForRef?(providerRef: string, workdir: string | null): ExecChannel | null;
  // Checkpoint capability (optional; absent = replay-only provider).
  // A checkpoint captures a session VM's state for later forking.
  createCheckpoint?(
    source_ref: string,
    opts: CreateCheckpointOpts,
  ): Promise<{ checkpoint_id: string }>;
  /** Create a new session VM as a fork of `checkpoint_id` on the source VM. */
  createSessionFromCheckpoint?(
    spec: SessionSpec,
    source: CheckpointSource,
  ): Promise<ProviderSession>;
  deleteCheckpoint?(source_ref: string, checkpoint_id: string): Promise<void>;
  listCheckpoints?(source_ref: string): Promise<string[]>;
}
