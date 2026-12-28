// Local provider: a session is a working directory on this machine plus
// child processes run inside it. This is the dev/test provider — it proves
// the whole loop (daemon, agent, broker, store) with zero cloud accounts.
//
// Environments use the same clean-room script replay mechanism as every
// cloud provider: no directory snapshots, no workspace divergence.

import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { LocalExecChannel } from "../channel.js";
import { sessionOutboxPath } from "../artifact-outbox.js";
import type { BootstrapFile, ComputeProvider, OrphanVerifyVm, ProviderSession, SessionSpec } from "./index.js";
import { normalizeBootstrapMode } from "./index.js";

/** Path segment holding every tenant workspace tree under the workspaces root. */
export const TENANTS_SEGMENT = "tenants";

/** The tenant workspace directory: `<workspacesRoot>/tenants/<tenantId>`. */
export function tenantWorkspaceDir(workspacesRoot: string, tenantId: string): string {
  return join(workspacesRoot, TENANTS_SEGMENT, tenantId);
}

export class LocalProvider implements ComputeProvider {
  readonly name = "local";
  readonly bootstrapStrategy = "detached" as const;
  readonly requiresBackgroundKeepalive = false;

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
    const dirName =
      spec.purpose === "verify" || spec.purpose === "checkpoint" ? `verify-${spec.session_id}` : spec.session_id;
    const workdir = join(tenantWorkspaceDir(this.rootDir, spec.tenant_id), "sessions", dirName, "workspace");
    mkdirSync(workdir, { recursive: true });
    if (spec.prepareOutbox) {
      mkdirSync(sessionOutboxPath(workdir), { recursive: true });
    }
    return { provider_ref: workdir, channel: new LocalExecChannel(workdir) };
  }

  async destroySession(session: ProviderSession): Promise<void> {
    const target = basename(session.provider_ref) === "workspace"
      ? dirname(session.provider_ref)
      : session.provider_ref;
    rmSync(target, { recursive: true, force: true });
  }

  async listVerificationVms(tenantId: string): Promise<OrphanVerifyVm[]> {
    const sessionsDir = join(tenantWorkspaceDir(this.rootDir, tenantId), "sessions");
    if (!existsSync(sessionsDir)) return [];
    const out: OrphanVerifyVm[] = [];
    for (const entry of readdirSync(sessionsDir)) {
      if (entry.startsWith("verify-")) {
        out.push({ provider_ref: join(sessionsDir, entry), label: entry });
      }
    }
    return out;
  }

  async destroyByRef(providerRef: string): Promise<void> {
    const tenantsRoot = resolve(this.rootDir, TENANTS_SEGMENT);
    const target = resolve(providerRef);
    const rel = relative(tenantsRoot, target);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || !basename(target).startsWith("verify-")) {
      throw new Error(`local provider: refusing to delete unexpected verification path: ${providerRef}`);
    }
    rmSync(target, { recursive: true, force: true });
  }

  channelForRef(providerRef: string, workdir: string | null): LocalExecChannel | null {
    const target = workdir ?? providerRef;
    return target ? new LocalExecChannel(target) : null;
  }

  async writeBootstrapFile(session: ProviderSession, file: BootstrapFile): Promise<string> {
    const safeName = basename(file.path);
    if (!safeName || safeName === "." || safeName === "..") {
      throw new Error(`local provider: invalid bootstrap file name: ${file.path}`);
    }
    // Vault bootstrap files (basename prefix ".cac-vault-") live outside
    // the session dir: in the requested directory when the host has it
    // (/dev/shm, tmpfs on Linux), else the OS temp dir. The token never
    // sits in the session workspace tree, and the replay cleanup that
    // sweeps the session dir never races it.
    const mode = Number.parseInt(normalizeBootstrapMode(file.mode), 8);
    if (safeName.startsWith(".cac-vault-")) {
      const dir = existsSync(dirname(file.path)) ? dirname(file.path) : tmpdir();
      const vaultDest = join(dir, safeName);
      writeFileSync(vaultDest, file.content, { encoding: "utf8", mode });
      return vaultDest;
    }
    const sessionDir = dirname(session.provider_ref);
    mkdirSync(sessionDir, { recursive: true });
    const dest = join(sessionDir, safeName);
    writeFileSync(dest, file.content, { encoding: "utf8", mode });
    return dest;
  }
}
