// Local provider: a session is a working directory on this machine plus
// child processes run inside it. This is the dev/test provider — it proves
// the whole loop (daemon, agent, broker, store) with zero cloud accounts.
//
// Phase 3 checkpoints: an environment checkpoint is a directory snapshot of
// a setup session's workspace, stored under the checkpoints root, keyed by
// the daemon-supplied snapshot id (tenants/<t>/environments/<name>/v<n>).
// The agent runtime dir (.cac-runtime: pid/log/exit files of background
// processes) is session-local state and is excluded from snapshots.

import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { LocalExecChannel } from "../channel.js";
import type { ComputeProvider, ProviderSession, SessionSpec } from "./index.js";

/** True when a path inside a workspace belongs to the agent runtime dir. */
function isRuntimePath(workdir: string, p: string): boolean {
  const rel = relative(workdir, p);
  return rel.split(sep).includes(".cac-runtime");
}

export class LocalProvider implements ComputeProvider {
  readonly name = "local";

  constructor(
    private rootDir: string,
    private checkpointsRoot: string = join(rootDir, "..", "checkpoints"),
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
    // Phase 1 local semantics: destroying a session removes its workspace.
    // (Sprites semantics differ: stop = checkpoint + destroy, see Phase 3.)
    rmSync(session.provider_ref, { recursive: true, force: true });
  }

  /** Resolve a daemon-supplied snapshot id / checkpoint ref under the checkpoints root, refusing escapes. */
  private checkpointPath(id: string): string {
    const parts = id.split("/").filter((s) => s.length > 0);
    if (parts.length === 0 || parts.some((s) => s === "." || s === "..")) {
      throw new Error(`local provider: invalid checkpoint id: ${id}`);
    }
    const dest = join(this.checkpointsRoot, ...parts);
    if (dest !== this.checkpointsRoot && !dest.startsWith(this.checkpointsRoot + sep)) {
      throw new Error(`local provider: checkpoint id escapes the checkpoints root: ${id}`);
    }
    return dest;
  }

  async snapshotWorkspace(session: ProviderSession, snapshotId: string): Promise<string> {
    const workdir = session.provider_ref;
    const dest = this.checkpointPath(snapshotId);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(join(dest, ".."), { recursive: true });
    cpSync(workdir, dest, {
      recursive: true,
      filter: (src) => !isRuntimePath(workdir, src),
    });
    return snapshotId;
  }

  async restoreWorkspace(session: ProviderSession, checkpointRef: string): Promise<void> {
    const src = this.checkpointPath(checkpointRef);
    if (!existsSync(src)) {
      throw new Error(`local provider: checkpoint not found: ${checkpointRef}`);
    }
    cpSync(src, session.provider_ref, { recursive: true });
  }
}
