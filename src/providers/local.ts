// Local provider: a session is a working directory on this machine plus
// child processes run inside it. This is the dev/test provider — it proves
// the whole loop (daemon, agent, broker, store) with zero cloud accounts.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { LocalExecChannel } from "../channel.js";
import type { ComputeProvider, ProviderSession, SessionSpec } from "./index.js";

export class LocalProvider implements ComputeProvider {
  readonly name = "local";

  constructor(private rootDir: string) {}

  available(): boolean {
    return true;
  }

  unavailableReason(): string | null {
    return null;
  }

  async createSession(spec: SessionSpec): Promise<ProviderSession> {
    const workdir = join(this.rootDir, "tenants", spec.tenant_id, "sessions", spec.session_id, "workspace");
    mkdirSync(workdir, { recursive: true });
    return { provider_ref: workdir, channel: new LocalExecChannel(workdir) };
  }

  async destroySession(session: ProviderSession): Promise<void> {
    // Phase 1 local semantics: destroying a session removes its workspace.
    // (Sprites semantics differ: stop = checkpoint + destroy, see Phase 3.)
    rmSync(session.provider_ref, { recursive: true, force: true });
  }
}
