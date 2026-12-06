// Local provider: a session is a working directory on this machine plus
// child processes run inside it. This is the dev/test provider — it proves
// the whole loop (daemon, agent, broker, store) with zero cloud accounts.
//
// Environments use the same clean-room script replay mechanism as every
// cloud provider: no directory snapshots, no workspace divergence.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { LocalExecChannel } from "../channel.js";
import type { BootstrapFile, ComputeProvider, ProviderSession, SessionSpec } from "./index.js";

export class LocalProvider implements ComputeProvider {
  readonly name = "local";

  constructor(
    private rootDir: string,
    /** A local session is a shell on the daemon host: off wherever the daemon is network-exposed. */
    private enabled: boolean = true,
  ) {}

  available(): boolean {
    return this.enabled;
  }

  unavailableReason(): string | null {
    return this.enabled
      ? null
      : "local provider disabled (it runs sessions on the daemon host; enable with CAC_ENABLE_LOCAL_PROVIDER=1 outside service mode)";
  }

  async createSession(spec: SessionSpec): Promise<ProviderSession> {
    if (!this.enabled) throw new Error(`local provider: ${this.unavailableReason()}`);
    const workdir = join(this.rootDir, "tenants", spec.tenant_id, "sessions", spec.session_id, "workspace");
    mkdirSync(workdir, { recursive: true });
    return { provider_ref: workdir, channel: new LocalExecChannel(workdir) };
  }

  async destroySession(session: ProviderSession): Promise<void> {
    const target = basename(session.provider_ref) === "workspace"
      ? dirname(session.provider_ref)
      : session.provider_ref;
    rmSync(target, { recursive: true, force: true });
  }

  async writeBootstrapFile(session: ProviderSession, file: BootstrapFile): Promise<string> {
    const safeName = basename(file.path);
    if (!safeName || safeName === "." || safeName === "..") {
      throw new Error(`local provider: invalid bootstrap file name: ${file.path}`);
    }
    const sessionDir = dirname(session.provider_ref);
    mkdirSync(sessionDir, { recursive: true });
    const dest = join(sessionDir, safeName);
    const mode = file.mode ? Number.parseInt(file.mode, 8) : 0o700;
    writeFileSync(dest, file.content, { encoding: "utf8", mode: Number.isNaN(mode) ? 0o700 : mode });
    return dest;
  }
}
