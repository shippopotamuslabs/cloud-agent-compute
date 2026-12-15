// Configuration loader: loads optional cac.json (or path from CAC_CONFIG)
// and applies environment variable overrides (env > file > defaults).
// When no config file exists, behavior matches pure env-var configuration.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_BOOTSTRAP_TIMEOUT_MS } from "./env-bootstrap.js";
import { resolveEnvWithDeprecation } from "./env.js";

export interface CacConfigFile {
  dataDir?: string;
  tenantId?: string;
  noStdio?: boolean;
  bootstrapTimeoutMs?: number;
  broker?: {
    type?: "local" | "cloudflare";
    cloudflare?: {
      accountId?: string;
      queueId?: string;
      dlqId?: string;
      apiToken?: string;
      tokenFile?: string;
    };
  };
  providers?: {
    sprites?: {
      token?: string;
      tokenFile?: string;
      apiUrl?: string;
    };
    flyMachines?: {
      token?: string;
      tokenFile?: string;
      app?: string;
      region?: string;
      image?: string;
      apiUrl?: string;
    };
  };
  http?: {
    host?: string;
    port?: number;
    dashboardPassword?: string;
    dashboardPasswordHash?: string;
    mcpPassword?: string;
  };
  wake?: {
    webhookUrl?: string;
    webhookSecret?: string;
    webhookTimeoutMs?: number;
    token?: string;
  };
  github?: {
    appId?: string;
    installationId?: string;
    apiUrl?: string;
    /** Repository slug ("owner/repo") bound to an environment or project name. */
    environmentRepos?: Record<string, string>;
  };
  firebase?: {
    projectId?: string;
  };
  entitlement?: {
    url?: string;
    token?: string;
    /** Override uids: a csv string or a list of uids. */
    overrideUids?: string | string[];
    timeoutMs?: number;
    cacheTtlMs?: number;
  };
}

export interface CacConfig {
  configFile: string | null;
  dataDir: string;
  tenantId: string;
  noStdio: boolean;
  bootstrapTimeoutMs: number;
  broker: {
    type: "local" | "cloudflare";
    cloudflare: {
      accountId?: string;
      queueId?: string;
      dlqId?: string;
      apiToken?: string;
      tokenFile?: string;
    };
  };
  providers: {
    sprites: {
      token?: string;
      tokenFile?: string;
      apiUrl: string;
    };
    flyMachines: {
      token?: string;
      tokenFile?: string;
      app?: string;
      region?: string;
      image: string;
      apiUrl: string;
    };
  };
  http: {
    host?: string;
    port: number;
    dashboardPassword?: string;
    dashboardPasswordHash?: string;
    mcpPassword?: string;
  };
  wake: {
    webhookUrl?: string;
    webhookSecret?: string;
    webhookTimeoutMs: number;
    token?: string;
  };
  /**
   * GitHub App minting (vault). Identifiers only: the app private key is
   * a vault secret (CAC_VAULT_GITHUB_APP_KEY) read from the daemon's
   * environment at mint time, never a config value.
   */
  github: {
    appId?: string;
    installationId?: string;
    apiUrl: string;
    environmentRepos: Record<string, string>;
  };
  firebase: {
    projectId: string;
  };
  entitlement: {
    url?: string;
    /** Shared secret for the Enclave entitlement endpoint. SECRET: masked in prints, never logged. */
    token?: string;
    overrideUids: string[];
    timeoutMs: number;
    cacheTtlMs: number;
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmpty(v: string | undefined): string | undefined {
  return v !== undefined && v !== "" ? v : undefined;
}

function optionalString(obj: Record<string, unknown>, key: string, ctx: string): string | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw new Error(`config error: ${ctx}.${key} must be a string`);
  return nonEmpty(v);
}

function optionalBoolean(obj: Record<string, unknown>, key: string, ctx: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Error(`config error: ${ctx}.${key} must be a boolean`);
  return v;
}

function parsePort(raw: unknown, source: string): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`config error: ${source} must be an integer port (0..65535)`);
  }
  return n;
}

function parseTimeoutMs(raw: unknown, source: string): number {
  const n = typeof raw === "number" ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`config error: ${source} must be a positive integer (ms)`);
  }
  return n;
}

function parseConfigFile(raw: unknown, filePath: string): CacConfigFile {
  if (!isRecord(raw)) throw new Error(`config error: ${filePath} must contain a JSON object`);

  const out: CacConfigFile = {};
  out.dataDir = optionalString(raw, "dataDir", "root");
  out.tenantId = optionalString(raw, "tenantId", "root");
  out.noStdio = optionalBoolean(raw, "noStdio", "root");
  if (raw.bootstrapTimeoutMs !== undefined) {
    out.bootstrapTimeoutMs = parseTimeoutMs(raw.bootstrapTimeoutMs, "bootstrapTimeoutMs");
  }

  if (raw.broker !== undefined) {
    if (!isRecord(raw.broker)) throw new Error("config error: broker must be an object");
    const typeRaw = optionalString(raw.broker, "type", "broker");
    if (typeRaw !== undefined && typeRaw !== "local" && typeRaw !== "cloudflare") {
      throw new Error(`config error: broker.type must be "local" or "cloudflare" (got ${JSON.stringify(typeRaw)})`);
    }
    let cloudflare: NonNullable<CacConfigFile["broker"]>["cloudflare"];
    if (raw.broker.cloudflare !== undefined) {
      if (!isRecord(raw.broker.cloudflare)) throw new Error("config error: broker.cloudflare must be an object");
      const cf = raw.broker.cloudflare;
      cloudflare = {
        accountId: optionalString(cf, "accountId", "broker.cloudflare"),
        queueId: optionalString(cf, "queueId", "broker.cloudflare"),
        dlqId: optionalString(cf, "dlqId", "broker.cloudflare"),
        apiToken: optionalString(cf, "apiToken", "broker.cloudflare"),
        tokenFile: optionalString(cf, "tokenFile", "broker.cloudflare"),
      };
    }
    out.broker = { type: typeRaw, cloudflare };
  }

  if (raw.providers !== undefined) {
    if (!isRecord(raw.providers)) throw new Error("config error: providers must be an object");
    let sprites: NonNullable<CacConfigFile["providers"]>["sprites"];
    if (raw.providers.sprites !== undefined) {
      if (!isRecord(raw.providers.sprites)) throw new Error("config error: providers.sprites must be an object");
      const sp = raw.providers.sprites;
      sprites = {
        token: optionalString(sp, "token", "providers.sprites"),
        tokenFile: optionalString(sp, "tokenFile", "providers.sprites"),
        apiUrl: optionalString(sp, "apiUrl", "providers.sprites"),
      };
    }
    let flyMachines: NonNullable<CacConfigFile["providers"]>["flyMachines"];
    if (raw.providers.flyMachines !== undefined) {
      if (!isRecord(raw.providers.flyMachines)) throw new Error("config error: providers.flyMachines must be an object");
      const fm = raw.providers.flyMachines;
      flyMachines = {
        token: optionalString(fm, "token", "providers.flyMachines"),
        tokenFile: optionalString(fm, "tokenFile", "providers.flyMachines"),
        app: optionalString(fm, "app", "providers.flyMachines"),
        region: optionalString(fm, "region", "providers.flyMachines"),
        image: optionalString(fm, "image", "providers.flyMachines"),
        apiUrl: optionalString(fm, "apiUrl", "providers.flyMachines"),
      };
    }
    out.providers = { sprites, flyMachines };
  }

  if (raw.http !== undefined) {
    if (!isRecord(raw.http)) throw new Error("config error: http must be an object");
    const h = raw.http;
    out.http = {
      host: optionalString(h, "host", "http"),
      port: h.port !== undefined ? parsePort(h.port, "http.port") : undefined,
      dashboardPassword: optionalString(h, "dashboardPassword", "http"),
      dashboardPasswordHash: optionalString(h, "dashboardPasswordHash", "http"),
      mcpPassword: optionalString(h, "mcpPassword", "http"),
    };
  }

  if (raw.wake !== undefined) {
    if (!isRecord(raw.wake)) throw new Error("config error: wake must be an object");
    const w = raw.wake;
    out.wake = {
      webhookUrl: optionalString(w, "webhookUrl", "wake"),
      webhookSecret: optionalString(w, "webhookSecret", "wake"),
      token: optionalString(w, "token", "wake"),
      webhookTimeoutMs: w.webhookTimeoutMs !== undefined ? parseTimeoutMs(w.webhookTimeoutMs, "wake.webhookTimeoutMs") : undefined,
    };
  }

  if (raw.github !== undefined) {
    if (!isRecord(raw.github)) throw new Error("config error: github must be an object");
    const g = raw.github;
    let environmentRepos: Record<string, string> | undefined;
    if (g.environmentRepos !== undefined) {
      if (!isRecord(g.environmentRepos)) {
        throw new Error("config error: github.environmentRepos must be an object mapping names to owner/repo slugs");
      }
      environmentRepos = {};
      for (const [k, v] of Object.entries(g.environmentRepos)) {
        if (typeof v !== "string" || v === "") {
          throw new Error(`config error: github.environmentRepos.${k} must be a non-empty owner/repo string`);
        }
        environmentRepos[k] = v;
      }
    }
    out.github = {
      appId: optionalString(g, "appId", "github"),
      installationId: optionalString(g, "installationId", "github"),
      apiUrl: optionalString(g, "apiUrl", "github"),
      environmentRepos,
    };
  }

  if (raw.firebase !== undefined) {
    if (!isRecord(raw.firebase)) throw new Error("config error: firebase must be an object");
    out.firebase = {
      projectId: optionalString(raw.firebase, "projectId", "firebase"),
    };
  }

  if (raw.entitlement !== undefined) {
    if (!isRecord(raw.entitlement)) throw new Error("config error: entitlement must be an object");
    const e = raw.entitlement;
    out.entitlement = {
      url: optionalString(e, "url", "entitlement"),
      token: optionalString(e, "token", "entitlement"),
      overrideUids: e.overrideUids !== undefined ? parseOverrideUids(e.overrideUids, "entitlement.overrideUids") : undefined,
      timeoutMs: e.timeoutMs !== undefined ? parseTimeoutMs(e.timeoutMs, "entitlement.timeoutMs") : undefined,
      cacheTtlMs: e.cacheTtlMs !== undefined ? parseTimeoutMs(e.cacheTtlMs, "entitlement.cacheTtlMs") : undefined,
    };
  }

  return out;
}

/** Override uids arrive as a csv string (env) or a list (cac.json): trim each, drop empties. */
function parseOverrideUids(raw: unknown, source: string): string[] {
  if (typeof raw === "string") {
    return raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v !== "string") throw new Error(`config error: ${source} must contain only strings`);
      const trimmed = v.trim();
      if (trimmed !== "") out.push(trimmed);
    }
    return out;
  }
  throw new Error(`config error: ${source} must be a csv string or a list of uids`);
}

function readTokenFile(filePath: string | undefined, throwOnError: boolean): string | undefined {
  if (!filePath) return undefined;
  try {
    return nonEmpty(readFileSync(filePath, "utf8").trim());
  } catch (err) {
    if (throwOnError) {
      throw new Error(`failed to read token file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return undefined;
  }
}

export function loadConfig(opts?: {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  warn?: (msg: string) => void;
}): CacConfig {
  const env = opts?.env ?? process.env;
  const cwd = opts?.cwd ?? process.cwd();
  const warn = opts?.warn;

  const explicitPath = nonEmpty(env.CAC_CONFIG?.trim());
  let configFile: string | null = null;
  let file: CacConfigFile = {};

  if (explicitPath) {
    const resolved = resolve(cwd, explicitPath);
    if (!existsSync(resolved)) {
      throw new Error(`config file not found: ${resolved}`);
    }
    configFile = resolved;
  } else {
    const defaultPath = join(cwd, "cac.json");
    if (existsSync(defaultPath)) {
      configFile = defaultPath;
    }
  }

  if (configFile) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(configFile, "utf8"));
    } catch (err) {
      throw new Error(
        `config error: invalid JSON in ${configFile}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    file = parseConfigFile(parsed, configFile);
  }

  const brokerType: "local" | "cloudflare" =
    env.CAC_BROKER !== undefined
      ? env.CAC_BROKER === "cloudflare"
        ? "cloudflare"
        : "local"
      : (file.broker?.type ?? "local");

  const envCfTokenFile = nonEmpty(env.CAC_CF_TOKEN_FILE);
  const fileCfTokenFile = file.broker?.cloudflare?.tokenFile;
  const cfTokenFile = envCfTokenFile ?? fileCfTokenFile;
  const cfApiToken =
    nonEmpty(env.CAC_CF_API_TOKEN) ??
    readTokenFile(envCfTokenFile, brokerType === "cloudflare") ??
    file.broker?.cloudflare?.apiToken ??
    readTokenFile(fileCfTokenFile, brokerType === "cloudflare");

  const envSpritesTokenFile = nonEmpty(env.CAC_SPRITES_TOKEN_FILE);
  const fileSpritesTokenFile = file.providers?.sprites?.tokenFile;
  const spritesTokenFile = envSpritesTokenFile ?? fileSpritesTokenFile;
  const spritesToken =
    nonEmpty(env.SPRITES_TOKEN) ??
    nonEmpty(env.CAC_SPRITES_TOKEN) ??
    readTokenFile(envSpritesTokenFile, false) ??
    file.providers?.sprites?.token ??
    readTokenFile(fileSpritesTokenFile, false);

  const envFlyTokenFile = nonEmpty(env.CAC_FLY_TOKEN_FILE);
  const fileFlyTokenFile = file.providers?.flyMachines?.tokenFile;
  const flyTokenFile = envFlyTokenFile ?? fileFlyTokenFile;
  const flyToken =
    nonEmpty(env.CAC_FLY_API_TOKEN) ??
    nonEmpty(env.FLY_API_TOKEN) ??
    readTokenFile(envFlyTokenFile, false) ??
    file.providers?.flyMachines?.token ??
    readTokenFile(fileFlyTokenFile, false);

  const dashboardPassword =
    resolveEnvWithDeprecation(env, "CAC_DASHBOARD_PASSWORD", "CAC_DASHBOARD_TOKEN", warn) ??
    file.http?.dashboardPassword;
  const dashboardPasswordHash = nonEmpty(env.CAC_DASHBOARD_PASSWORD_HASH) ?? file.http?.dashboardPasswordHash;
  const mcpPassword =
    resolveEnvWithDeprecation(env, "CAC_MCP_PASSWORD", "CAC_MCP_TOKEN", warn) ?? file.http?.mcpPassword;

  const port =
    env.CAC_DASHBOARD_PORT !== undefined && env.CAC_DASHBOARD_PORT !== ""
      ? parsePort(env.CAC_DASHBOARD_PORT, "CAC_DASHBOARD_PORT")
      : (file.http?.port ?? 8734);

  const webhookTimeoutMs =
    env.CAC_WAKE_WEBHOOK_TIMEOUT_MS !== undefined && env.CAC_WAKE_WEBHOOK_TIMEOUT_MS !== ""
      ? parseTimeoutMs(env.CAC_WAKE_WEBHOOK_TIMEOUT_MS, "CAC_WAKE_WEBHOOK_TIMEOUT_MS")
      : (file.wake?.webhookTimeoutMs ?? 5000);

  const bootstrapTimeoutMs =
    env.CAC_ENV_BOOTSTRAP_TIMEOUT_MS !== undefined && env.CAC_ENV_BOOTSTRAP_TIMEOUT_MS !== ""
      ? parseTimeoutMs(env.CAC_ENV_BOOTSTRAP_TIMEOUT_MS, "CAC_ENV_BOOTSTRAP_TIMEOUT_MS")
      : (file.bootstrapTimeoutMs ?? DEFAULT_BOOTSTRAP_TIMEOUT_MS);

  const entitlementTimeoutMs =
    env.CAC_ENTITLEMENT_TIMEOUT_MS !== undefined && env.CAC_ENTITLEMENT_TIMEOUT_MS !== ""
      ? parseTimeoutMs(env.CAC_ENTITLEMENT_TIMEOUT_MS, "CAC_ENTITLEMENT_TIMEOUT_MS")
      : (file.entitlement?.timeoutMs ?? 2000);

  const entitlementCacheTtlMs =
    env.CAC_ENTITLEMENT_CACHE_TTL_MS !== undefined && env.CAC_ENTITLEMENT_CACHE_TTL_MS !== ""
      ? parseTimeoutMs(env.CAC_ENTITLEMENT_CACHE_TTL_MS, "CAC_ENTITLEMENT_CACHE_TTL_MS")
      : (file.entitlement?.cacheTtlMs ?? 60_000);

  const entitlementOverrideUids =
    nonEmpty(env.CAC_ENTITLEMENT_OVERRIDE_UIDS) !== undefined
      ? parseOverrideUids(env.CAC_ENTITLEMENT_OVERRIDE_UIDS as string, "CAC_ENTITLEMENT_OVERRIDE_UIDS")
      : (file.entitlement?.overrideUids !== undefined
          ? parseOverrideUids(file.entitlement.overrideUids, "entitlement.overrideUids")
          : []);

  let envReposOverride: Record<string, string> | undefined;
  const envReposRaw = nonEmpty(env.CAC_GITHUB_ENV_REPOS);
  if (envReposRaw !== undefined) {
    let parsedRepos: unknown;
    try {
      parsedRepos = JSON.parse(envReposRaw);
    } catch {
      throw new Error("config error: CAC_GITHUB_ENV_REPOS must be a JSON object mapping names to owner/repo slugs");
    }
    if (!isRecord(parsedRepos)) {
      throw new Error("config error: CAC_GITHUB_ENV_REPOS must be a JSON object mapping names to owner/repo slugs");
    }
    envReposOverride = {};
    for (const [k, v] of Object.entries(parsedRepos)) {
      if (typeof v !== "string" || v === "") {
        throw new Error(`config error: CAC_GITHUB_ENV_REPOS.${k} must be a non-empty owner/repo string`);
      }
      envReposOverride[k] = v;
    }
  }

  return {
    configFile,
    dataDir: nonEmpty(env.CAC_DATA_DIR) ?? file.dataDir ?? join(cwd, ".data"),
    tenantId: nonEmpty(env.CAC_TENANT_ID) ?? file.tenantId ?? "default",
    noStdio: env.CAC_NO_STDIO !== undefined ? env.CAC_NO_STDIO === "1" : (file.noStdio ?? false),
    bootstrapTimeoutMs,
    broker: {
      type: brokerType,
      cloudflare: {
        accountId: nonEmpty(env.CAC_CF_ACCOUNT_ID) ?? file.broker?.cloudflare?.accountId,
        queueId: nonEmpty(env.CAC_CF_QUEUE_ID) ?? file.broker?.cloudflare?.queueId,
        dlqId: nonEmpty(env.CAC_CF_DLQ_ID) ?? file.broker?.cloudflare?.dlqId,
        apiToken: cfApiToken,
        tokenFile: cfTokenFile,
      },
    },
    providers: {
      sprites: {
        token: spritesToken,
        tokenFile: spritesTokenFile,
        apiUrl: (nonEmpty(env.CAC_SPRITES_API_URL) ?? file.providers?.sprites?.apiUrl ?? "https://api.sprites.dev").replace(
          /\/$/,
          "",
        ),
      },
      flyMachines: {
        token: flyToken,
        tokenFile: flyTokenFile,
        app: nonEmpty(env.CAC_FLY_MACHINES_APP) ?? file.providers?.flyMachines?.app,
        region: nonEmpty(env.CAC_FLY_MACHINES_REGION) ?? file.providers?.flyMachines?.region,
        image: nonEmpty(env.CAC_FLY_MACHINES_IMAGE) ?? file.providers?.flyMachines?.image ?? "debian:bookworm-slim",
        apiUrl: (
          nonEmpty(env.CAC_FLY_MACHINES_API_URL) ??
          file.providers?.flyMachines?.apiUrl ??
          "https://api.machines.dev"
        ).replace(/\/$/, ""),
      },
    },
    http: {
      host: nonEmpty(env.CAC_DASHBOARD_HOST) ?? file.http?.host,
      port,
      dashboardPassword,
      dashboardPasswordHash,
      mcpPassword,
    },
    wake: {
      webhookUrl: nonEmpty(env.CAC_WAKE_WEBHOOK_URL) ?? file.wake?.webhookUrl,
      webhookSecret: nonEmpty(env.CAC_WAKE_WEBHOOK_SECRET) ?? file.wake?.webhookSecret,
      webhookTimeoutMs,
      token: nonEmpty(env.CAC_WAKE_TOKEN) ?? file.wake?.token,
    },
    github: {
      appId: nonEmpty(env.CAC_GITHUB_APP_ID) ?? file.github?.appId,
      installationId: nonEmpty(env.CAC_GITHUB_APP_INSTALLATION_ID) ?? file.github?.installationId,
      apiUrl: (nonEmpty(env.CAC_GITHUB_API_URL) ?? file.github?.apiUrl ?? "https://api.github.com").replace(/\/$/, ""),
      environmentRepos: envReposOverride ?? file.github?.environmentRepos ?? {},
    },
    firebase: {
      projectId: nonEmpty(env.CAC_FIREBASE_PROJECT_ID) ?? file.firebase?.projectId ?? "enclave-497101",
    },
    entitlement: {
      url: nonEmpty(env.CAC_ENTITLEMENT_URL) ?? file.entitlement?.url,
      token: nonEmpty(env.CAC_ENTITLEMENT_TOKEN) ?? file.entitlement?.token,
      overrideUids: entitlementOverrideUids,
      timeoutMs: entitlementTimeoutMs,
      cacheTtlMs: entitlementCacheTtlMs,
    },
  };
}

function maskSecret(val: string | undefined): string | null {
  return val ? "***" : null;
}

/** Return the effective configuration as a JSON-safe object with every secret masked. */
export function formatRedactedConfig(cfg: CacConfig): Record<string, unknown> {
  return {
    configFile: cfg.configFile,
    dataDir: cfg.dataDir,
    tenantId: cfg.tenantId,
    noStdio: cfg.noStdio,
    bootstrapTimeoutMs: cfg.bootstrapTimeoutMs,
    broker: {
      type: cfg.broker.type,
      cloudflare: {
        accountId: cfg.broker.cloudflare.accountId ?? null,
        queueId: cfg.broker.cloudflare.queueId ?? null,
        dlqId: cfg.broker.cloudflare.dlqId ?? null,
        apiToken: maskSecret(cfg.broker.cloudflare.apiToken),
        tokenFile: cfg.broker.cloudflare.tokenFile ?? null,
      },
    },
    providers: {
      sprites: {
        token: maskSecret(cfg.providers.sprites.token),
        tokenFile: cfg.providers.sprites.tokenFile ?? null,
        apiUrl: cfg.providers.sprites.apiUrl,
      },
      flyMachines: {
        token: maskSecret(cfg.providers.flyMachines.token),
        tokenFile: cfg.providers.flyMachines.tokenFile ?? null,
        app: cfg.providers.flyMachines.app ?? null,
        region: cfg.providers.flyMachines.region ?? null,
        image: cfg.providers.flyMachines.image,
        apiUrl: cfg.providers.flyMachines.apiUrl,
      },
    },
    http: {
      host: cfg.http.host ?? null,
      port: cfg.http.port,
      dashboardPassword: maskSecret(cfg.http.dashboardPassword),
      dashboardPasswordHash: cfg.http.dashboardPasswordHash ? "set" : null,
      mcpPassword: maskSecret(cfg.http.mcpPassword),
    },
    wake: {
      webhookUrl: cfg.wake.webhookUrl ?? null,
      webhookSecret: maskSecret(cfg.wake.webhookSecret),
      token: maskSecret(cfg.wake.token),
      webhookTimeoutMs: cfg.wake.webhookTimeoutMs,
    },
    github: {
      appId: cfg.github.appId ?? null,
      installationId: cfg.github.installationId ?? null,
      apiUrl: cfg.github.apiUrl,
      environmentRepos: cfg.github.environmentRepos,
    },
    firebase: {
      projectId: cfg.firebase.projectId,
    },
    entitlement: {
      url: cfg.entitlement.url ?? null,
      token: maskSecret(cfg.entitlement.token),
      overrideUids: cfg.entitlement.overrideUids.length > 0 ? `set (n=${cfg.entitlement.overrideUids.length})` : null,
      timeoutMs: cfg.entitlement.timeoutMs,
      cacheTtlMs: cfg.entitlement.cacheTtlMs,
    },
  };
}
