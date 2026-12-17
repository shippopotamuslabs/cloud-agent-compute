// Compute providers. The daemon only ever sees this interface; swapping
// local <-> sprites (or a future provider) changes nothing above it.

import type { ExecChannel } from "../channel.js";

export interface BootstrapFile {
  /** Absolute guest path for the bootstrap file (e.g. /tmp/.cac-bootstrap-<nonce>.sh). */
  path: string;
  content: string;
  mode?: string;
}

export type SessionPurpose = "session" | "verify";

export interface SessionSpec {
  tenant_id: string;
  session_id: string;
  environment: string;
  project: string;
  /** Distinguishes ordinary sessions from disposable clean-room verification VMs. */
  purpose?: SessionPurpose;
  /** Optional files staged at VM creation (e.g. Fly Machines config.files). */
  bootstrapFiles?: BootstrapFile[];
}

export interface OrphanVerifyVm {
  provider_ref: string;
  label?: string;
}

/** One session-scheme VM listed by a provider (ENC-809 sprite reconciler). */
export interface ManagedSprite {
  provider_ref: string;
  label?: string;
}

export interface ProviderSession {
  /** Provider-side reference (local: workdir path; sprites: sprite name; fly-machines: machine id). */
  provider_ref: string;
  channel: ExecChannel;
  /** True when bootstrapFiles from SessionSpec were delivered natively at VM creation. */
  bootstrapFilesDelivered?: boolean;
}

export type BootstrapExecutionStrategy = "detached" | "attached";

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
  listSessionSprites?(): Promise<ManagedSprite[]>;
  /** List provider VMs marked as verification VMs for a tenant (for boot-time orphan reaping). */
  listVerificationVms?(tenantId: string): Promise<OrphanVerifyVm[]>;
  /** Destroy a verification VM directly by its provider_ref (used by boot-time orphan reaping). */
  destroyByRef?(providerRef: string): Promise<void>;
}
