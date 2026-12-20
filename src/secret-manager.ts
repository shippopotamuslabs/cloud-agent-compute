// GCP Secret Manager REST v1 client for per-tenant vault ciphertext
// storage (ENC-807). Zero runtime dependencies: global fetch plus
// node:crypto RS256 service-account auth.
//
// Storage only: this client moves opaque ciphertext bytes. Plaintext
// secret values and vault keys never reach this module. Errors carry
// HTTP status only, never response bodies, keys, or tokens.

import { isVaultSecretName } from "./vault.js";
import { CachedTokenSource, TokenExchangeError, exchangeServiceAccountJwt, signServiceAccountJwt } from "./service-account-token.js";

export interface TenantCiphertext {
  bytes: Buffer;
  /** Alias label recorded at upload, when the secret metadata carries one. */
  alias: string | null;
}

/** Minimal surface the daemon depends on, so tests inject a fake. */
export interface SecretManagerLike {
  /** GCP project the client reads and writes under, when the client knows one. */
  readonly projectId?: string;
  listTenantSecretNames(uid: string): Promise<string[]>;
  getCiphertext(uid: string, name: string): Promise<TenantCiphertext | null>;
  putCiphertext(uid: string, name: string, alias: string, bytes: Buffer): Promise<void>;
  exists(uid: string, name: string): Promise<boolean>;
}

export interface SecretManagerOptions {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
  /** Defaults to https://secretmanager.googleapis.com/v1. */
  apiUrl?: string;
  /** Defaults to https://oauth2.googleapis.com/token. */
  tokenUrl?: string;
  fetchFn?: typeof fetch;
  /** Clock override in epoch ms, for tests. */
  now?: () => number;
}

const DEFAULT_API_URL = "https://secretmanager.googleapis.com/v1";
const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Default Google endpoints (overridable per client for tests). */
export const SECRET_MANAGER_URLS = { api: DEFAULT_API_URL, token: DEFAULT_TOKEN_URL } as const;
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const REQUEST_TIMEOUT_MS = 5_000;
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const UID_RE = /^[A-Za-z0-9_-]+$/;

export function labelValue(v: string): string {
  // GCP label values are lowercase alphanumeric, underscore, hyphen, at
  // most 63 chars. The secret id keeps the exact vault name, so the
  // lossy label form never has to reconstruct it.
  return v.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 63);
}

const LABEL_SAFE_ALIAS_RE = /^[a-z0-9_-]{1,63}$/;

/**
 * True when an alias survives the GCP label encoding losslessly, so
 * the label read back at pull time still matches the AAD alias the
 * client encrypted under. Aliases outside the label charset (63
 * chars max) would be silently mangled and could never decrypt.
 */
export function isLabelSafeAlias(alias: unknown): boolean {
  return typeof alias === "string" && LABEL_SAFE_ALIAS_RE.test(alias) && labelValue(alias) === alias;
}

function assertUid(uid: string): void {
  if (typeof uid !== "string" || !UID_RE.test(uid) || uid === "-" || uid === "_") {
    throw new Error("invalid tenant id for secret store");
  }
}

function assertVaultName(name: string): void {
  if (!isVaultSecretName(name)) throw new Error("invalid vault secret name");
}

/** Secret id for one tenant vault name: cac-<uid>-<NAME>. */
export function tenantSecretId(uid: string, name: string): string {
  assertUid(uid);
  assertVaultName(name);
  return `cac-${uid}-${name}`;
}

export class SecretManagerClient implements SecretManagerLike {
  readonly projectId: string;
  private readonly clientEmail: string;
  private readonly privateKeyPem: string;
  private readonly apiUrl: string;
  private readonly tokenUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(opts: SecretManagerOptions) {
    if (!opts.projectId || !opts.clientEmail || !opts.privateKeyPem) {
      throw new Error("secret manager requires projectId, clientEmail, and privateKeyPem");
    }
    this.projectId = opts.projectId;
    this.clientEmail = opts.clientEmail;
    this.privateKeyPem = opts.privateKeyPem;
    this.apiUrl = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/$/, "");
    this.tokenUrl = opts.tokenUrl ?? DEFAULT_TOKEN_URL;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? (() => Date.now());
    this.tokenSource = new CachedTokenSource(async () => {
      const assertion = signServiceAccountJwt({
        clientEmail: this.clientEmail, privateKeyPem: this.privateKeyPem,
        tokenUrl: this.tokenUrl, claims: { scope: SCOPE }, nowMs: this.now(),
      });
      try {
        return await exchangeServiceAccountJwt({
          tokenUrl: this.tokenUrl, assertion, field: "access_token",
          fetchFn: (url, init) => this.fetchWithTimeout(String(url), init ?? {}),
        });
      } catch (err) {
        if (err instanceof TokenExchangeError) {
          throw new Error(err.status !== null ? `secret store token exchange failed: HTTP ${err.status}` : "secret store unavailable", { cause: err });
        }
        throw err;
      }
    }, this.now, TOKEN_EXPIRY_MARGIN_MS);
  }

  private projectPath(): string {
    return `${this.apiUrl}/projects/${encodeURIComponent(this.projectId)}`;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await this.fetchFn(url, { ...init, signal: controller.signal });
    } catch {
      throw new Error("secret store unavailable");
    } finally {
      clearTimeout(timer);
    }
  }

  private readonly tokenSource: CachedTokenSource;

  private async bearerToken(): Promise<string> {
    return this.tokenSource.getToken();
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.bearerToken();
    return this.fetchWithTimeout(`${this.projectPath()}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    });
  }

  async listTenantSecretNames(uid: string): Promise<string[]> {
    assertUid(uid);
    const prefix = `cac-${uid}-`;
    const names: string[] = [];
    let pageToken: string | undefined;
    do {
      const qs = new URLSearchParams({ pageSize: "100" });
      if (pageToken) qs.set("pageToken", pageToken);
      const res = await this.api(`/secrets?${qs.toString()}`);
      if (res.status !== 200) throw new Error(`secret store list failed: HTTP ${res.status}`);
      const body = (await res.json()) as { secrets?: unknown; nextPageToken?: unknown };
      if (Array.isArray(body.secrets)) {
        for (const entry of body.secrets) {
          const name = (entry as { name?: unknown })?.name;
          if (typeof name !== "string") continue;
          const id = name.split("/").pop() ?? "";
          if (!id.startsWith(prefix)) continue;
          const vaultName = id.slice(prefix.length);
          if (isVaultSecretName(vaultName)) names.push(vaultName);
        }
      }
      pageToken = typeof body.nextPageToken === "string" && body.nextPageToken !== "" ? body.nextPageToken : undefined;
    } while (pageToken);
    return names.sort();
  }

  async exists(uid: string, name: string): Promise<boolean> {
    const id = tenantSecretId(uid, name);
    const res = await this.api(`/secrets/${encodeURIComponent(id)}`);
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    throw new Error(`secret store lookup failed: HTTP ${res.status}`);
  }

  async getCiphertext(uid: string, name: string): Promise<TenantCiphertext | null> {
    const id = tenantSecretId(uid, name);
    const res = await this.api(`/secrets/${encodeURIComponent(id)}/versions/latest:access`);
    if (res.status === 404) return null;
    if (res.status !== 200) throw new Error(`secret store read failed: HTTP ${res.status}`);
    const body = (await res.json()) as { payload?: { data?: unknown } };
    const data = body.payload?.data;
    if (typeof data !== "string" || data === "") {
      throw new Error("secret store read returned an unexpected shape");
    }
    let alias: string | null = null;
    const meta = await this.api(`/secrets/${encodeURIComponent(id)}`);
    if (meta.status === 200) {
      const metaBody = (await meta.json()) as { labels?: Record<string, unknown> };
      if (typeof metaBody.labels?.alias === "string" && metaBody.labels.alias !== "") {
        alias = metaBody.labels.alias;
      }
    }
    return { bytes: Buffer.from(data, "base64"), alias };
  }

  async putCiphertext(uid: string, name: string, alias: string, bytes: Buffer): Promise<void> {
    const id = tenantSecretId(uid, name);
    const labels = {
      tenant_id: labelValue(uid),
      vault_name: labelValue(name),
      alias: labelValue(alias),
      managed_by: "cac",
    };
    const alreadyExists = await this.exists(uid, name);
    if (!alreadyExists) {
      const create = await this.api(`/secrets?secretId=${encodeURIComponent(id)}`, {
        method: "POST",
        body: JSON.stringify({
          replication: { automatic: {} },
          labels,
        }),
      });
      if (create.status !== 200 && create.status !== 201 && create.status !== 409) {
        throw new Error(`secret store create failed: HTTP ${create.status}`);
      }
    }
    const add = await this.api(`/secrets/${encodeURIComponent(id)}:addVersion`, {
      method: "POST",
      body: JSON.stringify({ payload: { data: bytes.toString("base64") } }),
    });
    if (add.status !== 200 && add.status !== 201) {
      throw new Error(`secret store write failed: HTTP ${add.status}`);
    }
    if (alreadyExists) {
      // Refresh labels on every re-put so a changed alias (the AAD the
      // latest ciphertext was encrypted under) never leaves a stale
      // label behind; the stored bytes stay exactly as uploaded.
      const patch = await this.api(`/secrets/${encodeURIComponent(id)}?updateMask=labels`, {
        method: "PATCH",
        body: JSON.stringify({ labels }),
      });
      if (patch.status !== 200) {
        throw new Error(`secret store label update failed: HTTP ${patch.status}`);
      }
    }
  }
}
