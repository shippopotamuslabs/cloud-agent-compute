// Sprites provider: real client code against the documented Fly.io Sprites
// REST API (https://api.sprites.dev):
//   PUT    /v1/sprites/{name}            create a sprite
//   POST   /v1/sprites/{name}/exec       run a command, JSON body {"command": "..."}
//   DELETE /v1/sprites/{name}            destroy a sprite
// Auth: `Authorization: Bearer <token>` where the token comes from
// SPRITES_TOKEN (the documented env var) or CAC_SPRITES_TOKEN.
//
// ACTIVATION GATE: this provider reports itself unavailable unless a token
// is present in the environment. It never creates an account and, without
// a token, never makes a network call. It is therefore UNTESTED against
// live Fly by design until Sean provides an account (see status file).
// CAC_SPRITES_API_URL overrides the base URL (used by the mock-server test).

import type { ExecChannel } from "../channel.js";
import type { ExecResult } from "../types.js";
import type { ComputeProvider, ProviderSession, SessionSpec } from "./index.js";

export interface SpritesOptions {
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export class SpritesExecChannel implements ExecChannel {
  readonly workdir = "$HOME/cac-workspace";

  constructor(
    private spriteName: string,
    private api: SpritesApi,
  ) {}

  async run(command: string, opts: { input?: string; timeout_ms?: number } = {}): Promise<ExecResult> {
    let full = `cd "${this.workdir}" && ${command}`;
    if (opts.input !== undefined) {
      // The REST exec shape has no documented stdin field, so deliver stdin
      // as a base64 temp file redirected into the command.
      const b64 = Buffer.from(opts.input, "utf8").toString("base64");
      full = `printf '%s' '${b64}' | base64 -d > /tmp/.cac-stdin && ${full} < /tmp/.cac-stdin`;
    }
    return this.api.exec(this.spriteName, full, opts.timeout_ms);
  }
}

class SpritesApi {
  constructor(
    private token: string,
    private baseUrl: string,
    private timeoutMs: number,
  ) {}

  private async request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<{ status: number; text: string }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      return { status: res.status, text: await res.text() };
    } finally {
      clearTimeout(timer);
    }
  }

  async createSprite(name: string): Promise<void> {
    const res = await this.request("PUT", `/v1/sprites/${encodeURIComponent(name)}`, {});
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`sprites: create ${name} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
  }

  async deleteSprite(name: string): Promise<void> {
    const res = await this.request("DELETE", `/v1/sprites/${encodeURIComponent(name)}`);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`sprites: delete ${name} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
  }

  async exec(name: string, command: string, timeoutMs?: number): Promise<ExecResult> {
    const res = await this.request("POST", `/v1/sprites/${encodeURIComponent(name)}/exec`, { command }, timeoutMs);
    if (res.status < 200 || res.status >= 300) {
      return { stdout: "", stderr: `sprites exec failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`, exit_code: 1 };
    }
    // The documented quick-start posts {"command": "..."}; response bodies in
    // the wild are JSON with stdout/stderr/exit fields. Parse defensively and
    // fall back to treating the raw body as stdout.
    try {
      const j = JSON.parse(res.text) as Record<string, unknown>;
      const stdout = typeof j.stdout === "string" ? j.stdout : "";
      const stderr = typeof j.stderr === "string" ? j.stderr : "";
      const code = j.exit_code ?? j.exitCode ?? j.code;
      return { stdout, stderr, exit_code: typeof code === "number" ? code : 0 };
    } catch {
      return { stdout: res.text, stderr: "", exit_code: 0 };
    }
  }
}

function spriteNameFor(spec: SessionSpec): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-");
  return `cac-${clean(spec.tenant_id)}-${clean(spec.session_id).slice(0, 24)}`;
}

export class SpritesProvider implements ComputeProvider {
  readonly name = "sprites";
  private api: SpritesApi | null;
  private reason: string | null;

  constructor(opts: SpritesOptions = {}) {
    const token = opts.token ?? process.env.SPRITES_TOKEN ?? process.env.CAC_SPRITES_TOKEN;
    const baseUrl = (opts.baseUrl ?? process.env.CAC_SPRITES_API_URL ?? "https://api.sprites.dev").replace(/\/$/, "");
    if (!token) {
      this.api = null;
      this.reason =
        "sprites provider unavailable: no Fly/Sprites credentials in env (set SPRITES_TOKEN once Sean provides an account)";
    } else {
      this.api = new SpritesApi(token, baseUrl, opts.timeoutMs ?? 30_000);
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
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const name = spriteNameFor(spec);
    await this.api.createSprite(name);
    const channel = new SpritesExecChannel(name, this.api);
    const mk = await channel.run(`mkdir -p "${channel.workdir}"`);
    if (mk.exit_code !== 0) {
      throw new Error(`sprites: could not create workspace in ${name}: ${mk.stderr.slice(0, 300)}`);
    }
    return { provider_ref: name, channel };
  }

  async destroySession(session: ProviderSession): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.deleteSprite(session.provider_ref);
  }

  // Phase 3 checkpoints: the documented Sprites client surface implemented
  // here (create / exec / delete) exposes no checkpoint or snapshot
  // endpoint, so workspace snapshots are UNSUPPORTED until the provider is
  // live and a documented API for them is wired in. These throw on purpose:
  // reporting a checkpoint_ref that does not exist would fake a successful
  // publish, which is worse than failing loudly.
  async snapshotWorkspace(_session: ProviderSession, _snapshotId: string): Promise<string> {
    throw new Error(
      "sprites provider: workspace checkpoints unsupported until live — the documented Sprites API client exposes no checkpoint/snapshot endpoint, so no checkpoint was taken",
    );
  }

  async restoreWorkspace(_session: ProviderSession, _checkpointRef: string): Promise<void> {
    throw new Error(
      "sprites provider: workspace checkpoints unsupported until live — the documented Sprites API client exposes no checkpoint/snapshot endpoint, so nothing was restored",
    );
  }
}
