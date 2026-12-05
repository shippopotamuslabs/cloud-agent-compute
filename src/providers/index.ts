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
}
