// Fly Machines provider: client for the Fly.io Machines REST API
// (https://api.machines.dev), using the LIVE-VERIFIED shapes probed on
// 2026-12-05 against a throwaway app/machine (cleaned up afterward):
//
//   POST   /v1/apps/{app}/machines
//          JSON body: { name?, region?, config: { image, init: { cmd },
//                       guest: { cpu_kind, cpus, memory_mb }, auto_destroy: false } }
//          Returns 200 JSON with { id, instance_id, state, region, ... }.
//   GET    /v1/apps/{app}/machines/{id}/wait?state=started&instance_id={iid}&timeout=60
//          Returns 200 JSON { ok: true, state: "started", ... }.
//   POST   /v1/apps/{app}/machines/{id}/exec
//          JSON body: { command: ["bash", "-c", "<shell>"], timeout: <sec> }
//          Returns 200 JSON { stdout, stderr, exit_code, exit_signal }.
//   DELETE /v1/apps/{app}/machines/{id}?force=true
//          Returns 200 JSON { ok: true }.
//
// Auth: `Authorization: Bearer <token>` from CAC_FLY_API_TOKEN, FLY_API_TOKEN,
// or CAC_FLY_TOKEN_FILE.
//
// ACTIVATION GATE: this provider reports itself unavailable and makes zero
// network calls unless both a token and CAC_FLY_MACHINES_APP are configured.

import { readFileSync } from "node:fs";
import { deliverFileViaExec, deliverStdinViaExec, STDIN_CHUNK_CHARS, type ExecChannel } from "../channel.js";
import { sessionOutboxPath } from "../artifact-outbox.js";
import type { ExecResult } from "../types.js";
import type { BootstrapFile, ComputeProvider, OrphanVerifyVm, ProviderSession, SessionSpec } from "./index.js";
import { normalizeBootstrapMode } from "./index.js";
import {
  legacyTenantSegment as sharedLegacyTenantSegment,
  providerVmNameFor,
  tenantNameSegment,
} from "./tenant-name.js";

export { tenantNameSegment };

/** Legacy tenant segment for a tenant id (matches machines created before ENC-987). */
export function legacyTenantSegment(tenantId: string): string {
  return sharedLegacyTenantSegment(tenantId, "default");
}

export function machineNameFor(spec: SessionSpec): string {
  // Checkpoint capture is Sprites-only and capability-gated in the daemon;
  // checkpoint purpose falls back to verify naming here.
  return providerVmNameFor(spec.purpose === "checkpoint" ? { ...spec, purpose: "verify" } : spec);
}

export interface FlyMachinesOptions {
  token?: string;
  app?: string;
  region?: string;
  image?: string;
  baseUrl?: string;
  timeoutMs?: number;
  cpuKind?: string;
  cpus?: number;
  memoryMb?: number;
  /** Reports malformed verification metadata. Defaults to stderr. */
  warn?: (msg: string) => void;
}

interface MachineRecord {
  id: string;
  instance_id?: string;
  state?: string;
}

/** One Fly API list payload entry. Metadata stays untyped here: the payload is untrusted, and listMachines normalizes it at the boundary. */
export interface MachineListEntry {
  id: string;
  name?: string;
  state?: string;
  config?: { metadata?: Record<string, unknown> };
}

class FlyMachinesApi {
  private appBase: string;

  constructor(
    private token: string,
    private app: string,
    baseUrl: string,
    private timeoutMs: number,
  ) {
    this.appBase = `${baseUrl}/v1/apps/${encodeURIComponent(app)}/machines`;
  }

  private async requestJson(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ status: number; text: string }> {
    const timeoutSig = AbortSignal.timeout(timeoutMs ?? this.timeoutMs);
    const res = await fetch(`${this.appBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig,
    });
    return { status: res.status, text: await res.text() };
  }

  async createMachine(spec: {
    name: string;
    region?: string;
    image: string;
    cpuKind: string;
    cpus: number;
    memoryMb: number;
    files?: Array<{ guest_path: string; raw_value: string }>;
    metadata?: Record<string, string>;
  }): Promise<MachineRecord> {
    const config: Record<string, unknown> = {
      image: spec.image,
      init: { cmd: ["sleep", "infinity"] },
      guest: { cpu_kind: spec.cpuKind, cpus: spec.cpus, memory_mb: spec.memoryMb },
      auto_destroy: false,
      ...(spec.files && spec.files.length > 0 ? { files: spec.files } : {}),
      ...(spec.metadata ? { metadata: spec.metadata } : {}),
    };
    const body: Record<string, unknown> = {
      name: spec.name,
      ...(spec.region ? { region: spec.region } : {}),
      config,
    };
    const res = await this.requestJson("POST", "", body);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`fly-machines: create in ${this.app} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
    const parsed = JSON.parse(res.text) as Record<string, unknown>;
    if (typeof parsed.id !== "string" || !parsed.id) {
      throw new Error("fly-machines: create response missing machine id");
    }
    return {
      id: parsed.id,
      instance_id: typeof parsed.instance_id === "string" ? parsed.instance_id : undefined,
      state: typeof parsed.state === "string" ? parsed.state : undefined,
    };
  }

  async waitStarted(id: string, instanceId?: string): Promise<void> {
    const params = new URLSearchParams({ state: "started", timeout: "60" });
    if (instanceId) params.set("instance_id", instanceId);
    const res = await this.requestJson("GET", `/${encodeURIComponent(id)}/wait?${params.toString()}`, undefined, 65_000);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`fly-machines: wait started ${id} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
  }

  async exec(id: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
    const effectiveMs = timeoutMs ?? 60_000;
    const timeoutSec = Math.max(1, Math.ceil(effectiveMs / 1000));
    const res = await this.requestJson(
      "POST",
      `/${encodeURIComponent(id)}/exec`,
      { command: ["bash", "-c", command], timeout: timeoutSec },
      Math.max(this.timeoutMs, timeoutSec * 1000 + 5_000),
      signal,
    );
    if (res.status < 200 || res.status >= 300) {
      return {
        stdout: "",
        stderr: `fly-machines exec failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`,
        exit_code: 1,
      };
    }
    const j = JSON.parse(res.text) as { stdout?: unknown; stderr?: unknown; exit_code?: unknown; exit_signal?: unknown };
    const exitCode =
      typeof j.exit_code === "number"
        ? j.exit_code
        : typeof j.exit_signal === "number" && j.exit_signal > 0
          ? 128 + j.exit_signal
          : 1;
    return {
      stdout: typeof j.stdout === "string" ? j.stdout : "",
      stderr: typeof j.stderr === "string" ? j.stderr : "",
      exit_code: exitCode,
    };
  }

  async deleteMachine(id: string): Promise<void> {
    const res = await this.requestJson("DELETE", `/${encodeURIComponent(id)}?force=true`);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`fly-machines: delete ${id} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
  }

  async listMachines(): Promise<MachineListEntry[]> {
    const res = await this.requestJson("GET", "");
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`fly-machines: list in ${this.app} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
    const parsed: unknown = JSON.parse(res.text);
    if (!Array.isArray(parsed)) return [];
    // Normalize the untrusted payload at the boundary: only string fields
    // and a plain-object metadata map survive into MachineListEntry.
    const out: MachineListEntry[] = [];
    for (const raw of parsed) {
      if (typeof raw !== "object" || raw === null) continue;
      const entry = raw as Record<string, unknown>;
      const config =
        typeof entry.config === "object" && entry.config !== null && !Array.isArray(entry.config)
          ? (entry.config as Record<string, unknown>)
          : undefined;
      const metadata =
        config && typeof config.metadata === "object" && config.metadata !== null && !Array.isArray(config.metadata)
          ? (config.metadata as Record<string, unknown>)
          : undefined;
      out.push({
        id: typeof entry.id === "string" ? entry.id : "",
        name: typeof entry.name === "string" ? entry.name : undefined,
        state: typeof entry.state === "string" ? entry.state : undefined,
        ...(metadata ? { config: { metadata } } : {}),
      });
    }
    return out;
  }
}

export class FlyMachinesExecChannel implements ExecChannel {
  readonly workdir = "/workspace/cac-workspace";

  constructor(
    private machineId: string,
    private api: FlyMachinesApi,
  ) {}

  async run(command: string, opts: { input?: string; timeout_ms?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    let full = `mkdir -p "${this.workdir}" && cd "${this.workdir}" && ${command}`;
    if (opts.input !== undefined) {
      // No stdin field on this exec shape either: deliver via temp file,
      // chunked past the threshold so no single argv grows with the
      // payload (CAC-113).
      const b64 = Buffer.from(opts.input, "utf8").toString("base64");
      if (b64.length > STDIN_CHUNK_CHARS) {
        const failed = await deliverStdinViaExec(
          (chunkCommand, chunkOpts) =>
            this.api.exec(this.machineId, chunkCommand, chunkOpts?.timeout_ms, chunkOpts?.signal),
          opts.input,
          opts,
        );
        if (failed) return failed;
        full = `${full} < /tmp/.cac-stdin`;
      } else {
        full = `printf '%s' '${b64}' | base64 -d > /tmp/.cac-stdin && ${full} < /tmp/.cac-stdin`;
      }
    }
    return this.api.exec(this.machineId, full, opts.timeout_ms, opts.signal);
  }
}

export class FlyMachinesProvider implements ComputeProvider {
  readonly name = "fly-machines";
  readonly bootstrapStrategy = "detached" as const;
  readonly requiresBackgroundKeepalive = false;
  private api: FlyMachinesApi | null;
  private reason: string | null;
  private region?: string;
  private image: string;
  private cpuKind: string;
  private cpus: number;
  private memoryMb: number;
  private warn: (msg: string) => void;
  private flaggedMalformed = new Set<string>();

  constructor(opts: FlyMachinesOptions = {}) {
    let token = opts.token ?? process.env.CAC_FLY_API_TOKEN ?? process.env.FLY_API_TOKEN;
    const tokenFile = process.env.CAC_FLY_TOKEN_FILE;
    if (!token && tokenFile) {
      try {
        token = readFileSync(tokenFile, "utf8").trim() || undefined;
      } catch {
        token = undefined;
      }
    }
    const app = opts.app ?? process.env.CAC_FLY_MACHINES_APP;
    this.region = opts.region ?? process.env.CAC_FLY_MACHINES_REGION;
    this.image = opts.image ?? process.env.CAC_FLY_MACHINES_IMAGE ?? "debian:bookworm-slim";
    this.cpuKind = opts.cpuKind ?? "shared";
    this.cpus = opts.cpus ?? 1;
    this.memoryMb = opts.memoryMb ?? 256;
    this.warn = opts.warn ?? ((msg) => process.stderr.write(`${msg}\n`));
    const baseUrl = (opts.baseUrl ?? process.env.CAC_FLY_MACHINES_API_URL ?? "https://api.machines.dev").replace(
      /\/$/,
      "",
    );

    if (!token || !app) {
      this.api = null;
      this.reason =
        "fly-machines provider unavailable: set CAC_FLY_API_TOKEN (or FLY_API_TOKEN / CAC_FLY_TOKEN_FILE) and CAC_FLY_MACHINES_APP";
    } else {
      this.api = new FlyMachinesApi(token, app, baseUrl, opts.timeoutMs ?? 30_000);
      this.reason = null;
    }
  }

  available(): boolean {
    return this.api !== null;
  }

  unavailableReason(): string | null {
    return this.reason;
  }

  async createSession(spec: SessionSpec): Promise<ProviderSession> {
    if (!this.api) throw new Error(this.reason ?? "fly-machines provider unavailable");
    const files = spec.bootstrapFiles?.map((f) => ({
      guest_path: f.path,
      raw_value: Buffer.from(f.content, "utf8").toString("base64"),
    }));
    const metadata =
      spec.purpose === "verify" || spec.purpose === "checkpoint"
        ? {
            cac_purpose: "verify",
            cac_tenant_id: spec.tenant_id,
            cac_environment: spec.environment,
            cac_verify_session_id: spec.session_id,
          }
        : undefined;
    const machine = await this.api.createMachine({
      name: machineNameFor(spec),
      region: this.region,
      image: this.image,
      cpuKind: this.cpuKind,
      cpus: this.cpus,
      memoryMb: this.memoryMb,
      files,
      metadata,
    });
    try {
      await this.api.waitStarted(machine.id, machine.instance_id);
      const channel = new FlyMachinesExecChannel(machine.id, this.api);
      const dirs = spec.prepareOutbox
        ? `"${channel.workdir}" "${sessionOutboxPath(channel.workdir)}"`
        : `"${channel.workdir}"`;
      const mk = await channel.run(`mkdir -p ${dirs}`);
      if (mk.exit_code !== 0) {
        throw new Error(`fly-machines: could not create workspace in ${machine.id}: ${mk.stderr.slice(0, 300)}`);
      }
      return {
        provider_ref: machine.id,
        channel,
        bootstrapFilesDelivered: Boolean(files && files.length > 0),
      };
    } catch (err) {
      await this.api.deleteMachine(machine.id).catch(() => {});
      throw err;
    }
  }

  async destroySession(session: ProviderSession): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "fly-machines provider unavailable");
    await this.api.deleteMachine(session.provider_ref);
  }

  async listVerificationVms(tenantId: string): Promise<OrphanVerifyVm[]> {
    if (!this.api) throw new Error(this.reason ?? "fly-machines provider unavailable");
    // ENC-1121: match on exact cac_tenant_id metadata only. Name prefixes
    // collide across tenants, so a name match proves nothing about tenancy.
    const machines = await this.api.listMachines();
    const results: OrphanVerifyVm[] = [];
    for (const m of machines) {
      if (!m.id || m.state === "destroyed") continue;
      const metadata = m.config?.metadata;
      if (metadata?.cac_purpose !== "verify") continue;
      const metaTenant = metadata?.cac_tenant_id;
      if (typeof metaTenant !== "string" || metaTenant.trim().length === 0) {
        // Fail closed: flag for operator cleanup with the machine id only.
        // The log carries shapes, so tenant values stay out of it. Each
        // machine flags once per provider instance; the daemon lists once
        // per tenant, so a malformed machine meets every tenant sweep.
        if (!this.flaggedMalformed.has(m.id)) {
          this.flaggedMalformed.add(m.id);
          this.warn(
            `[cac] fly-machines: excluded verification machine ${m.id} with missing cac_tenant_id metadata; operator cleanup required`,
          );
        }
        continue;
      }
      if (metaTenant !== tenantId) continue;
      results.push({ provider_ref: m.id, label: m.name ?? m.id });
    }
    return results;
  }

  async destroyByRef(providerRef: string): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "fly-machines provider unavailable");
    await this.api.deleteMachine(providerRef);
  }

  channelForRef(providerRef: string, _workdir: string | null): FlyMachinesExecChannel | null {
    if (!this.api) return null;
    return new FlyMachinesExecChannel(providerRef, this.api);
  }

  async writeBootstrapFile(session: ProviderSession, file: BootstrapFile): Promise<string> {
    const failed = await deliverFileViaExec(session.channel, {
      path: file.path,
      content: file.content,
      mode: normalizeBootstrapMode(file.mode),
    });
    if (failed) {
      throw new Error(`fly-machines: writeBootstrapFile ${file.path} failed: ${failed.stderr.slice(0, 300)}`);
    }
    return file.path;
  }
}
