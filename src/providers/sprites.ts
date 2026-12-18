// Sprites provider: client for the Fly.io Sprites REST API
// (https://api.sprites.dev), using the LIVE-VERIFIED shapes recorded in
// ~/workspace/custom-connectors/custom.sprites/CONNECTOR.md (verified end
// to end on 2026-12-05 through the connector's sprites_api.py helper):
//
//   POST   /v1/sprites                  create, JSON body {"name": "<name>"}
//                                       (PUT /v1/sprites/{name} returns
//                                       404 "sprite not found" — the product
//                                       page shows that shape, it is wrong)
//   GET    /v1/sprites                  list: {sprites: [...], org: {...}}
//   POST   /v1/sprites/{name}/exec      command as repeated `cmd` query
//                                       params, one per argv element, NO
//                                       JSON body (a {"command": ...} body
//                                       runs nothing). Response is
//                                       application/octet-stream framed
//                                       with one-byte markers — see
//                                       parseSpritesExecFrames.
//   DELETE /v1/sprites/{name}           destroy, expects 204.
//
// Auth: `Authorization: Bearer <token>` where the token comes from
// SPRITES_TOKEN or CAC_SPRITES_TOKEN.
//
// ACTIVATION GATE: this provider reports itself unavailable unless a token
// is present in the environment. It never creates an account and, without
// a token, never makes a network call. The provider's shapes are verified
// live via the connector helper; the daemon itself is mock-tested only
// (see test/sprites.test.ts) until a token is wired in at deploy time.
// CAC_SPRITES_API_URL overrides the base URL (used by the mock-server test).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ExecChannel } from "../channel.js";
import type { ExecResult } from "../types.js";
import type {
  BootstrapFile,
  ComputeProvider,
  OrphanVerifyVm,
  ProviderSession,
  ProviderVmRef,
  SessionSpec,
} from "./index.js";

export interface SpritesOptions {
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
  onApiResult?: (info: { outcome: "ok" | "http_error" | "network_error"; status?: number }) => void;
}

export interface SpriteInfo {
  id?: string;
  name: string;
  status?: string;
  url?: string;
  organization?: string;
}

export interface SpriteList {
  sprites: SpriteInfo[];
  org: Record<string, unknown> | null;
}

/**
 * Parse a Sprites exec response body into stdout / stderr / exit_code.
 *
 * The response is application/octet-stream framed with ONE-BYTE markers:
 * 0x01 prefixes a stdout chunk, 0x02 prefixes a stderr chunk, and a final
 * 0x03 frame's second byte is the exit code. The byte stream carries NO
 * length prefixes, so frame splitting follows the marker bytes themselves:
 * a chunk's payload runs until the next byte that can start a frame. This
 * is exactly the approach the live-verified connector helper
 * (sprites_api.py) takes — text output rarely contains these control
 * bytes, so treating them as boundaries is reliable in practice — and it
 * is deliberately NOT a length-prefixed parser; do not "improve" it into
 * one, the wire format has no lengths to read.
 */
export function parseSpritesExecFrames(raw: Buffer): ExecResult {
  const stdoutParts: Buffer[] = [];
  const stderrParts: Buffer[] = [];
  let exitCode: number | null = null;
  let i = 0;
  while (i < raw.length) {
    const marker = raw[i];
    if (marker === 0x03) {
      exitCode = i + 1 < raw.length ? raw[i + 1] : null;
      break;
    }
    // Collect this chunk's payload until the next plausible frame start:
    // a marker byte that is followed by at least one more byte. (A marker
    // value as the very last byte of the stream is payload, not a frame —
    // same rule as the verified helper.)
    let j = i + 1;
    const buf: number[] = [];
    while (j < raw.length) {
      const b = raw[j];
      if ((b === 0x01 || b === 0x02 || b === 0x03) && j + 1 < raw.length) break;
      buf.push(b);
      j += 1;
    }
    if (marker === 0x01) stdoutParts.push(Buffer.from(buf));
    else if (marker === 0x02) stderrParts.push(Buffer.from(buf));
    i = j > i ? j : i + 1;
  }
  const stdout = Buffer.concat(stdoutParts).toString("utf8");
  let stderr = Buffer.concat(stderrParts).toString("utf8");
  if (exitCode === null) {
    // No exit frame: the stream ended abnormally. Report failure rather
    // than guessing success.
    if (stderr && !stderr.endsWith("\n")) stderr += "\n";
    stderr += "sprites exec: response stream ended without an exit frame";
    exitCode = 1;
  }
  return { stdout, stderr, exit_code: exitCode };
}

export class SpritesExecChannel implements ExecChannel {
  readonly workdir = "$HOME/cac-workspace";

  constructor(
    private spriteName: string,
    private api: SpritesApi,
  ) {}

  async run(command: string, opts: { input?: string; timeout_ms?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    // mkdir -p first, always: on a fresh sprite the workspace does not
    // exist yet, so a bare `cd` prefix deadlocks the bootstrap (learned
    // live 2026-12-05 — createSession's own mkdir call cd'd into the
    // directory it was about to create). The mkdir is idempotent, so
    // paying it on every exec is the simple correct shape.
    let full = `mkdir -p "${this.workdir}" && cd "${this.workdir}" && ${command}`;
    if (opts.input !== undefined) {
      // The exec shape has no stdin field, so deliver stdin as a base64
      // temp file redirected into the command.
      const b64 = Buffer.from(opts.input, "utf8").toString("base64");
      full = `printf '%s' '${b64}' | base64 -d > /tmp/.cac-stdin && ${full} < /tmp/.cac-stdin`;
    }
    return this.api.exec(this.spriteName, full, opts.timeout_ms, opts.signal);
  }
}

class SpritesApi {
  constructor(
    private token: string,
    private baseUrl: string,
    private timeoutMs: number,
    private onApiResult?: SpritesOptions["onApiResult"],
  ) {}
  private report(outcome: "ok" | "http_error" | "network_error", status?: number): void {
    try { this.onApiResult?.({ outcome, ...(status !== undefined ? { status } : {}) }); } catch { /* must not break request */ }
  }

  private async fetchWithTimeout(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: string },
    timeoutMs?: number,
  ): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: init.method,
        headers: { Authorization: `Bearer ${this.token}`, ...init.headers },
        body: init.body,
        signal: ctrl.signal,
      });
      this.report(res.status < 400 ? "ok" : "http_error", res.status);
      return res;
    } catch (err) {
      this.report("network_error");
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<{ status: number; text: string }> {
    const res = await this.fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      timeoutMs,
    );
    return { status: res.status, text: await res.text() };
  }

  /** POST /v1/sprites with {"name": name}. Returns the created sprite. */
  async createSprite(name: string): Promise<SpriteInfo> {
    const res = await this.requestJson("POST", "/v1/sprites", { name });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`sprites: create ${name} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
    try {
      const j = JSON.parse(res.text) as Record<string, unknown>;
      return {
        id: typeof j.id === "string" ? j.id : undefined,
        name: typeof j.name === "string" ? j.name : name,
        status: typeof j.status === "string" ? j.status : undefined,
        url: typeof j.url === "string" ? j.url : undefined,
        organization: typeof j.organization === "string" ? j.organization : undefined,
      };
    } catch {
      // A 2xx with a non-JSON body still means the sprite was created.
      return { name };
    }
  }

  /** GET /v1/sprites → {sprites: [...], org: {...}}. */
  async listSprites(): Promise<SpriteList> {
    const res = await this.requestJson("GET", "/v1/sprites");
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`sprites: list failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
    const j = JSON.parse(res.text) as Record<string, unknown>;
    const sprites = Array.isArray(j.sprites) ? (j.sprites as SpriteInfo[]) : [];
    const org = j.org && typeof j.org === "object" ? (j.org as Record<string, unknown>) : null;
    return { sprites, org };
  }

  /** DELETE /v1/sprites/{name}; the API answers 204 with no body. */
  async deleteSprite(name: string): Promise<void> {
    const res = await this.requestJson("DELETE", `/v1/sprites/${encodeURIComponent(name)}`);
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`sprites: delete ${name} failed: HTTP ${res.status}: ${res.text.slice(0, 300)}`);
    }
  }

  /**
   * PUT /v1/sprites/{name}/fs/write?path=...&mode=...&mkdir=true
   * Writes raw file bytes directly onto the Sprite filesystem.
   */
  async writeFile(name: string, path: string, content: string, mode = "0700"): Promise<void> {
    const params = new URLSearchParams({ path, mode, mkdir: "true" });
    const url = `${this.baseUrl}/v1/sprites/${encodeURIComponent(name)}/fs/write?${params.toString()}`;
    const res = await this.fetchWithTimeout(url, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: content,
    });
    if (res.status < 200 || res.status >= 300) {
      const text = await res.text().catch(() => "");
      throw new Error(`sprites: writeFile ${path} on ${name} failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    await res.text().catch(() => undefined);
  }

  /**
   * POST /v1/sprites/{name}/exec with the command as repeated `cmd` query
   * parameters — argv is ["bash", "-c", command], matching the verified
   * helper, since this provider's channel runs shell command strings.
   * The request body is empty; the response is the framed octet stream
   * parsed by parseSpritesExecFrames.
   */
  async exec(name: string, command: string, timeoutMs?: number, signal?: AbortSignal): Promise<ExecResult> {
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const params = new URLSearchParams();
    for (const part of ["bash", "-c", command]) params.append("cmd", part);
    const url = `${this.baseUrl}/v1/sprites/${encodeURIComponent(name)}/exec?${params.toString()}`;
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    // Keep the timer armed across both response headers and streaming body
    // download so a long attached exec still enforces its timeout.
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}` },
        body: "",
        signal: ctrl.signal,
      });
      this.report(res.status < 400 ? "ok" : "http_error", res.status);
      const raw = Buffer.from(await res.arrayBuffer());
      if (res.status < 200 || res.status >= 300) {
        return {
          stdout: "",
          stderr: `sprites exec failed: HTTP ${res.status}: ${raw.toString("utf8").slice(0, 300)}`,
          exit_code: 1,
        };
      }
      return parseSpritesExecFrames(raw);
    } catch (err) {
      this.report("network_error");
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

function sanitizeTenantChars(tenantId: string): string {
  return tenantId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Legacy tenant segment (pre-ENC-809 scheme), kept to match existing sprites. */
function sanitizeTenant(tenantId: string): string {
  return sanitizeTenantChars(tenantId).slice(0, 16);
}

/** Legacy tenant segment for a tenant id (matches sprites created before ENC-809). */
export function legacyTenantSegment(tenantId: string): string {
  return sanitizeTenant(tenantId);
}

/**
 * Tenant-safe name segment (ENC-809): a short readable part plus the first
 * 16 hex chars of sha256 over the RAW tenant id. Hashing the raw id is
 * what keeps tenants distinct when their sanitized forms collide (same
 * first 16 chars, case-only differences, "_" vs "-"). Sprite names are
 * at most 64 bytes, start with a letter/digit, use only letters, digits,
 * "_", "." and "-", contain no "--", and are stored lowercase; this
 * segment plus the fixed affixes stays within all of those bounds.
 */
export function tenantNameSegment(tenantId: string): string {
  const readable =
    sanitizeTenantChars(tenantId)
      .slice(0, 8)
      .replace(/-+$/, "") || "t";
  const hash = createHash("sha256").update(tenantId, "utf8").digest("hex").slice(0, 16);
  return `${readable}-${hash}`;
}

export function spriteNameFor(spec: SessionSpec): string {
  // Sprites rejects names that end in a hyphen ("invalid sprite name
  // format", learned live 2026-12-05: a 24-char UUID slice ends mid-group
  // on a '-'). Build the unique part from hex digits only, and trim the
  // tenant segment, so the name always starts and ends alphanumeric.
  const segment = tenantNameSegment(spec.tenant_id);
  const unique = spec.session_id.replace(/[^a-f0-9]/gi, "").toLowerCase().slice(0, 16);
  return spec.purpose === "verify" ? `cac-${segment}-verify-${unique}` : `cac-${segment}-${unique}`;
}

/** New-scheme tenant segment: readable part (<=8 chars) + "-<hash16>". */
function isNewTenantSegment(segment: string): boolean {
  if (!/-([a-f0-9]{16})$/.test(segment)) return false;
  const readable = segment.slice(0, -17);
  return (
    readable.length >= 1 &&
    readable.length <= 8 &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(readable)
  );
}

/** Legacy tenant segment (sanitized tenant id, at most 16 chars). */
function isLegacyTenantSegment(segment: string): boolean {
  return (
    segment.length <= 16 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(segment) &&
    !segment.includes("--")
  );
}

/**
 * Parse a session-scheme sprite name into its tenant segment, accepting
 * both the ENC-809 scheme (`cac-<seg>-<unique16>`, seg = readable-hash16)
 * and the legacy scheme (`cac-<sanitized>-<unique16>`). Verify-scheme
 * names (`...-verify-<unique16>`) are excluded: they are owned by the
 * boot sweep, never by the session reconciler.
 *
 * Verify exclusion is segment-shape reasoning, not a bare suffix match:
 * the segment (name minus `cac-` and the trailing `-<unique16>`) counts
 * as verify-scheme only when stripping a trailing `-verify` leaves a
 * valid tenant segment AND the unstripped segment is not itself a valid
 * session segment. When both parses are valid the name is genuinely
 * ambiguous (e.g. `cac-acme-verify-<unique16>` is a legacy session sprite
 * for tenant `acme-verify` and a legacy verify sprite for tenant
 * `acme`); the session parse wins. That is safe because identity is
 * settled downstream by exact registry-ref attribution, and an active
 * publish's verify ref is protected by the reconciler's live set.
 */
export function parseSessionSpriteName(
  name: string,
): { scheme: "new" | "legacy"; segment: string } | null {
  if (!name.startsWith("cac-")) return null;
  if (!/-[a-f0-9]{16}$/.test(name)) return null;
  const segment = name.slice(4, name.length - 17);
  if (!segment) return null;
  if (segment.endsWith("-verify")) {
    const stripped = segment.slice(0, -"-verify".length);
    const strippedIsTenant =
      isNewTenantSegment(stripped) || isLegacyTenantSegment(stripped);
    const unstrippedIsSession =
      isNewTenantSegment(segment) || isLegacyTenantSegment(segment);
    if (strippedIsTenant && !unstrippedIsSession) return null;
  }
  if (isNewTenantSegment(segment)) return { scheme: "new", segment };
  if (isLegacyTenantSegment(segment)) return { scheme: "legacy", segment };
  return null;
}

export class SpritesProvider implements ComputeProvider {
  readonly name = "sprites";
  readonly bootstrapStrategy = "attached" as const;
  readonly requiresBackgroundKeepalive = true;
  private api: SpritesApi | null;
  private reason: string | null;

  constructor(opts: SpritesOptions = {}) {
    // Token sources, in order: explicit option, SPRITES_TOKEN,
    // CAC_SPRITES_TOKEN, then the file named by CAC_SPRITES_TOKEN_FILE.
    // The file route exists so the owner can install the credential into
    // the daemon's machine himself (e.g. via the sprite CLI) without the
    // token ever passing through Muse's vault, chat, or this process's
    // environment spec.
    let token = opts.token ?? process.env.SPRITES_TOKEN ?? process.env.CAC_SPRITES_TOKEN;
    const tokenFile = process.env.CAC_SPRITES_TOKEN_FILE;
    if (!token && tokenFile) {
      try {
        token = readFileSync(tokenFile, "utf8").trim() || undefined;
      } catch {
        token = undefined;
      }
    }
    const baseUrl = (opts.baseUrl ?? process.env.CAC_SPRITES_API_URL ?? "https://api.sprites.dev").replace(/\/$/, "");
    if (!token) {
      this.api = null;
      this.reason =
        "sprites provider unavailable: no Fly/Sprites credentials (set SPRITES_TOKEN or CAC_SPRITES_TOKEN_FILE once Sean provides an account)";
    } else {
      this.api = new SpritesApi(token, baseUrl, opts.timeoutMs ?? 30_000, opts.onApiResult);
      this.reason = null;
    }
  }

  available(): boolean {
    return this.api !== null;
  }

  unavailableReason(): string | null {
    return this.reason;
  }

  /** List the org's sprites (GET /v1/sprites). Throws when unavailable. */
  async listSprites(): Promise<SpriteList> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    return this.api.listSprites();
  }

  async createSession(spec: SessionSpec): Promise<ProviderSession> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const name = spriteNameFor(spec);
    await this.api.createSprite(name);
    const channel = new SpritesExecChannel(name, this.api);
    const mk = await channel.run(`mkdir -p "${channel.workdir}"`);
    if (mk.exit_code !== 0) {
      // Bootstrap failed: destroy the sprite we just made so a failed
      // create never leaks a billed resource (learned live 2026-12-05,
      // the first failed bootstrap left an orphan behind).
      await this.api.deleteSprite(name).catch(() => {});
      throw new Error(`sprites: could not create workspace in ${name}: ${mk.stderr.slice(0, 300)}`);
    }
    return { provider_ref: name, channel };
  }

  async destroySession(session: ProviderSession): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.deleteSprite(session.provider_ref);
  }

  async listSessionVms(): Promise<ProviderVmRef[]> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    const { sprites } = await this.api.listSprites();
    return sprites
      .filter((s) => typeof s.name === "string" && parseSessionSpriteName(s.name) !== null)
      .map((s) => ({ provider_ref: s.name, label: s.name }));
  }

  async listVerificationVms(tenantId: string): Promise<OrphanVerifyVm[]> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    // ENC-809: match the new tenant segment and the legacy segment, so a
    // mid-publish deploy still reaps verify VMs created before the deploy.
    const prefixes = [
      `cac-${tenantNameSegment(tenantId)}-verify-`,
      `cac-${legacyTenantSegment(tenantId)}-verify-`,
    ];
    const { sprites } = await this.api.listSprites();
    return sprites
      .filter(
        (s) =>
          typeof s.name === "string" &&
          prefixes.some(
            (prefix) => s.name.startsWith(prefix) && /^[a-f0-9]{16}$/.test(s.name.slice(prefix.length)),
          ),
      )
      .map((s) => ({ provider_ref: s.name, label: s.name }));
  }

  async destroyByRef(providerRef: string): Promise<void> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.deleteSprite(providerRef);
  }

  channelForRef(providerRef: string, _workdir: string | null): SpritesExecChannel | null {
    if (!this.api) return null;
    return new SpritesExecChannel(providerRef, this.api);
  }

  async writeBootstrapFile(session: ProviderSession, file: BootstrapFile): Promise<string> {
    if (!this.api) throw new Error(this.reason ?? "sprites provider unavailable");
    await this.api.writeFile(session.provider_ref, file.path, file.content, file.mode ?? "0700");
    return file.path;
  }
}
