// Compute providers. The daemon only ever sees this interface; swapping
// local <-> sprites (or a future provider) changes nothing above it.

import type { ExecChannel } from "../channel.js";

export interface SessionSpec {
  tenant_id: string;
  session_id: string;
  environment: string;
  project: string;
}

export interface ProviderSession {
  /** Provider-side reference (local: workdir path; sprites: sprite name). */
  provider_ref: string;
  channel: ExecChannel;
}

export interface ComputeProvider {
  readonly name: string;
  /** False when the provider cannot be used right now (e.g. no credentials). */
  available(): boolean;
  /** Human-readable reason when unavailable. */
  unavailableReason(): string | null;
  createSession(spec: SessionSpec): Promise<ProviderSession>;
  destroySession(session: ProviderSession): Promise<void>;
  /**
   * Phase 3: snapshot a session's workspace as an environment checkpoint,
   * identified by `snapshotId` (a provider-opaque id chosen by the daemon).
   * Returns the checkpoint_ref to record in the env.published event.
   * Providers without a checkpoint capability must throw a clear
   * "unsupported" error — never fake a checkpoint_ref.
   */
  snapshotWorkspace(session: ProviderSession, snapshotId: string): Promise<string>;
  /**
   * Phase 3: restore a previously snapshotted checkpoint into a fresh
   * session's workspace (called before the session starts). Same honesty
   * rule as snapshotWorkspace: unsupported means throw, not silently skip.
   */
  restoreWorkspace(session: ProviderSession, checkpointRef: string): Promise<void>;
}
