// Configuration loader: loads optional cac.json (or path from CAC_CONFIG)
// and applies environment variable overrides (env > file > defaults).
// When no config file exists, behavior matches pure env-var configuration.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_BOOTSTRAP_TIMEOUT_MS } from "./env-bootstrap.js";
import {
  DEFAULT_RATE_CARD,
  parseProviderPrices,
  validateRateCard,
  type RateCard,
} from "./metering.js";
import { resolveEnvWithDeprecation } from "./env.js";
import type { StorageBudgetOptions } from "./store.js";
import { DEFAULT_GITHUB_OAUTH_CALLBACK_ORIGIN } from "./github-oauth.js";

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
      reaperIntervalMs?: number;
      reaperGraceMs?: number;
      reaperEnabled?: boolean;
      zombieStaleMs?: number;
      checkpointEnabled?: boolean;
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
    assertionSecret?: string;
    assertionSecretPrevious?: string;
    assertionKid?: string;
    assertionKidPrevious?: string;
    breakglassBearerMode?: string;
  };
  wake?: {
    webhookUrl?: string;
    webhookSecret?: string;
    webhookTimeoutMs?: number;
    token?: string;
  };
  github?: {
    appId?: string;
    /** Operator-tenant installation only (ENC-808); other tenants register their own. */
    installationId?: string;
    oauthClientId?: string;
    /** GitHub App OAuth client secret (secret). Prefer env over committing this. */
    oauthClientSecret?: string;
    /** HMAC secret signing OAuth connect state (secret). */
    oauthStateSecret?: string;
    /** GitHub App webhook HMAC secret (secret). Prefer env over committing this. */
    webhookSecret?: string;
    oauthCallbackOrigin?: string;
    apiUrl?: string;
    /** Repository slug ("owner/repo") bound to an environment or project name. */
    environmentRepos?: Record<string, string>;
  };
  firebase?: {
    projectId?: string;
    webApiKey?: string;
  };
  googleOidc?: {
    clientId?: string;
    /** OAuth client secret (secret). Prefer env over committing this. */
    clientSecret?: string;
    redirectUri?: string;
  };
  entitlement?: {
    url?: string;
    token?: string;
    /** Override uids: a csv string or a list of uids. */
    overrideUids?: string | string[];
    timeoutMs?: number;
    cacheTtlMs?: number;
  };
  usageLedger?: {
    url?: string;
    callerEmail?: string;
    /** Ledger caller private key (secret). Prefer env over committing this. */
    callerPrivateKeyPem?: string;
    maxLivePerTenant?: number;
    maxLifetimeMs?: number;
    estimatedLifetimeMs?: number;
    timeoutMs?: number;
  };
  metering?: {
    rateCardVersion?: string;
    currency?: string;
    /** Provider name to integer micro-USD per minute. */
    providers?: Record<string, number>;
  };
  storage?: StorageBudgetOptions;
  telemetry?: { endpoint?: string; username?: string; password?: string; exportIntervalMs?: number };
  gcp?: {
    secretManagerProjectId?: string;
    serviceAccountEmail?: string;
    /** Service-account JSON (secret). Prefer env or a key file over committing this. */
    serviceAccountKeyJson?: string;
    /** Path to a service-account JSON file (or a PEM file). */
    serviceAccountKeyFile?: string;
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
      /** Sprite orphan reconciler cadence (ENC-809); non-secret. */
      reaperIntervalMs: number;
      reaperGraceMs: number;
      reaperEnabled: boolean;
      /** Zombie session staleness threshold (ENC-999, default 24h); non-secret. */
      zombieStaleMs: number;
      /** Sprite checkpoint creation on publish (ENC-1080); non-secret. */
      checkpointEnabled: boolean;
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
    /** Gateway tenant assertion keyring (ENC-1031): HMAC secrets stay secret; kids are public identifiers. */
    assertionSecret?: string;
    assertionSecretPrevious?: string;
    assertionKid: string;
    assertionKidPrevious: string;
    /**
     * Break-glass bearer mode (ENC-1044): "allow" keeps the legacy
     * bearer as the owner break-glass path on the MCP HTTP transport;
     * "retire" makes the bearer a gateway-assertion transport only and
     * refuses a bearer call with no assertion. Resolved from
     * CAC_BREAKGLASS_BEARER_MODE over the cac.json field of the same
     * name and shape. Defaults "allow": the direct break-glass path
     * stays live until the operator flips the mode after the dashboard
     * admin sign-in and the gateway-assertion cutover are both
     * verified.
     */
    breakglassBearerMode: "allow" | "retire";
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
   * environment at mint time, never a config value. `installationId`
   * is the operator tenant's installation only (ENC-808); non-operator
   * tenants register their own installation through the account API.
   */
  github: {
    appId?: string;
    installationId?: string;
    /** GitHub App OAuth (ENC-1023): client id is a public identifier; the
     * client and state secrets are SECRET (masked, never logged, Fly
     * secrets in production) and unlock only the connect/callback flow.
     * callbackOrigin is a public identifier; the callback path is fixed. */
    oauthClientId?: string;
    oauthClientSecret?: string;
    oauthStateSecret?: string;
    /** Webhook HMAC secret (ENC-1023 P2-B). SECRET: masked, never logged; unlocks only POST /auth/github/webhook. */
    webhookSecret?: string;
    oauthCallbackOrigin: string;
    apiUrl: string;
    environmentRepos: Record<string, string>;
  };
  firebase: {
    projectId: string;
    /**
     * API key of the registered Firebase web app for this project.
     * A public identifier that ships in every Firebase web client,
     * not a secret. The OIDC flow's Identity Toolkit exchange runs
     * under it (ENC-1045).
     */
    webApiKey: string;
  };
  /**
   * Server-side Google sign-in for the dashboard (ENC-1045): an OAuth
   * 2.0 web client for the Firebase project, used by the daemon's OIDC
   * authorization-code flow. The client id is a public identifier; the
   * client secret is SECRET: masked in prints, never logged, and in
   * production it lives in Fly secrets only. The flow is enabled only
   * when both id and secret resolve; the redirect URI defaults to the
   * production dashboard callback and is overridable for staging.
   */
  googleOidc: {
    clientId?: string;
    clientSecret?: string;
    redirectUri: string;
  };
  entitlement: {
    url?: string;
    /** Shared secret for the Enclave entitlement endpoint. SECRET: masked in prints, never logged. */
    token?: string;
    overrideUids: string[];
    timeoutMs: number;
    cacheTtlMs: number;
  };
  /**
   * GCP Secret Manager for per-tenant vault ciphertext (ENC-807).
   * Ciphertext storage only: GCP never sees plaintext values or vault
   * keys. Unconfigured (no service-account key material) keeps tenant
   * vault behavior as before. Key material fields are SECRET: masked
   * in prints, never logged.
   */
  gcp: {
    secretManagerProjectId?: string;
    serviceAccountEmail?: string;
    serviceAccountKeyJson?: string;
    serviceAccountKeyFile?: string;
    /** Resolved SA private key PEM. SECRET: masked in prints, never logged. */
    serviceAccountPrivateKeyPem?: string;
  };
  /**
   * Usage metering rate card (ENC-810), fully resolved: cac.json
   * `metering` section over the zero-price default, replaced whole by
   * CAC_RATE_CARD_JSON when set. Prices are not secrets and print
   * unmasked. Unconfigured prices are all zero: real minutes at cost 0.
   */
  metering: RateCard;
  /** ENC-811 ledger config. URL unset means the gate is not wired. The
   * caller key is the ledger service account's own key, separate from
   * every other credential domain. */
  usageLedger: {
    url?: string; callerEmail?: string; callerPrivateKeyPem?: string;
    maxLivePerTenant?: number; maxLifetimeMs?: number;
    estimatedLifetimeMs?: number; timeoutMs?: number;
  };
  /**
   * Event-log growth budgets (ENC-812), fully resolved: cac.json
   * `storage` section under the CAC_TENANT_EVENT_BUDGET_BYTES /
   * CAC_MAX_EVENT_BYTES env overrides. Absent fields mean unlimited:
   * the mechanism ships off and the operator sets a prod value after
   * reading the /api/system storage numbers. Byte counts, not secrets:
   * they print unmasked.
   */
  storage: StorageBudgetOptions;
  telemetry: { endpoint?: string; username?: string; password?: string; exportIntervalMs: number };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nonEmpty(v: string | undefined): string | undefined {
  return v !== undefined && v !== "" ? v : undefined;
}

/** Sprite env-boolean flag: unset/empty env falls back to the file value (or true); only "0" disables. */
function envEnabledFlag(envValue: string | undefined, fileValue: boolean | undefined): boolean {
  return envValue !== undefined && envValue !== "" ? envValue !== "0" : (fileValue ?? true);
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

/**
 * Strict positive byte count (ENC-812): a JSON number must be an integer
 * >= 1; a string (env vars) must be decimal digits only and >= 1. Zero
 * is a config error here: "unlimited" is spelled by omitting the value.
 */
function parsePositiveBytes(raw: unknown, source: string): number {
  let n: number;
  if (typeof raw === "number") {
    n = raw;
  } else if (typeof raw === "string" && /^[0-9]+$/.test(raw)) {
    n = Number(raw);
  } else {
    throw new Error(`config error: ${source} must be a positive integer (bytes)`);
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`config error: ${source} must be a positive integer (bytes)`);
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
        reaperIntervalMs:
          sp.reaperIntervalMs !== undefined
            ? parseTimeoutMs(sp.reaperIntervalMs, "providers.sprites.reaperIntervalMs")
            : undefined,
        reaperGraceMs:
          sp.reaperGraceMs !== undefined
            ? parseTimeoutMs(sp.reaperGraceMs, "providers.sprites.reaperGraceMs")
            : undefined,
        reaperEnabled: optionalBoolean(sp, "reaperEnabled", "providers.sprites"),
        zombieStaleMs:
          sp.zombieStaleMs !== undefined
            ? parseTimeoutMs(sp.zombieStaleMs, "providers.sprites.zombieStaleMs")
            : undefined,
        checkpointEnabled: optionalBoolean(sp, "checkpointEnabled", "providers.sprites"),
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
      assertionSecret: optionalString(h, "assertionSecret", "http"),
      assertionSecretPrevious: optionalString(h, "assertionSecretPrevious", "http"),
      assertionKid: optionalString(h, "assertionKid", "http"),
      assertionKidPrevious: optionalString(h, "assertionKidPrevious", "http"),
      breakglassBearerMode: optionalString(h, "breakglassBearerMode", "http"),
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
      oauthClientId: optionalString(g, "oauthClientId", "github"),
      oauthClientSecret: optionalString(g, "oauthClientSecret", "github"),
      oauthStateSecret: optionalString(g, "oauthStateSecret", "github"),
      webhookSecret: optionalString(g, "webhookSecret", "github"),
      oauthCallbackOrigin: optionalString(g, "oauthCallbackOrigin", "github"),
      apiUrl: optionalString(g, "apiUrl", "github"),
      environmentRepos,
    };
  }

  if (raw.firebase !== undefined) {
    if (!isRecord(raw.firebase)) throw new Error("config error: firebase must be an object");
    out.firebase = {
      projectId: optionalString(raw.firebase, "projectId", "firebase"),
      webApiKey: optionalString(raw.firebase, "webApiKey", "firebase"),
    };
  }

  if (raw.googleOidc !== undefined) {
    if (!isRecord(raw.googleOidc)) throw new Error("config error: googleOidc must be an object");
    out.googleOidc = {
      clientId: optionalString(raw.googleOidc, "clientId", "googleOidc"),
      clientSecret: optionalString(raw.googleOidc, "clientSecret", "googleOidc"),
      redirectUri: optionalString(raw.googleOidc, "redirectUri", "googleOidc"),
    };
  }

  if (raw.gcp !== undefined) {
    if (!isRecord(raw.gcp)) throw new Error("config error: gcp must be an object");
    const g = raw.gcp;
    out.gcp = {
      secretManagerProjectId: optionalString(g, "secretManagerProjectId", "gcp"),
      serviceAccountEmail: optionalString(g, "serviceAccountEmail", "gcp"),
      serviceAccountKeyJson: optionalString(g, "serviceAccountKeyJson", "gcp"),
      serviceAccountKeyFile: optionalString(g, "serviceAccountKeyFile", "gcp"),
    };
  }

  if (raw.usageLedger !== undefined) {
    if (!isRecord(raw.usageLedger)) throw new Error("config error: usageLedger must be an object");
    const u = raw.usageLedger;
    const positive = (v: unknown, name: string): number | undefined =>
      v !== undefined ? parseTimeoutMs(v, `usageLedger.${name}`) : undefined;
    out.usageLedger = {
      url: optionalString(u, "url", "usageLedger"),
      callerEmail: optionalString(u, "callerEmail", "usageLedger"),
      callerPrivateKeyPem: optionalString(u, "callerPrivateKeyPem", "usageLedger"),
      maxLivePerTenant: positive(u.maxLivePerTenant, "maxLivePerTenant"),
      maxLifetimeMs: positive(u.maxLifetimeMs, "maxLifetimeMs"),
      estimatedLifetimeMs: positive(u.estimatedLifetimeMs, "estimatedLifetimeMs"),
      timeoutMs: positive(u.timeoutMs, "timeoutMs"),
    };
  }

  if (raw.metering !== undefined) {
    if (!isRecord(raw.metering)) throw new Error("config error: metering must be an object");
    const m = raw.metering;
    // Version/currency are validated strictly here (not via optionalString):
    // a present-but-empty value is a config error, never a silent default.
    let rateCardVersion: string | undefined;
    if (m.rateCardVersion !== undefined) {
      if (typeof m.rateCardVersion !== "string" || m.rateCardVersion.trim() === "") {
        throw new Error("config error: metering.rateCardVersion must be a non-empty string");
      }
      rateCardVersion = m.rateCardVersion;
    }
    let currency: string | undefined;
    if (m.currency !== undefined) {
      if (typeof m.currency !== "string" || m.currency.trim() === "") {
        throw new Error("config error: metering.currency must be a non-empty string");
      }
      currency = m.currency;
    }
    out.metering = {
      rateCardVersion,
      currency,
      providers: m.providers !== undefined ? parseProviderPrices(m.providers, "metering.providers") : undefined,
    };
  }

  if (raw.storage !== undefined) {
    if (!isRecord(raw.storage)) throw new Error("config error: storage must be an object");
    const s = raw.storage;
    out.storage = {
      tenantEventBudgetBytes:
        s.tenantEventBudgetBytes !== undefined
          ? parsePositiveBytes(s.tenantEventBudgetBytes, "storage.tenantEventBudgetBytes")
          : undefined,
      maxEventBytes:
        s.maxEventBytes !== undefined ? parsePositiveBytes(s.maxEventBytes, "storage.maxEventBytes") : undefined,
    };
  }

  if (raw.telemetry !== undefined) {
    if (!isRecord(raw.telemetry)) throw new Error("config error: telemetry must be an object");
    const t = raw.telemetry;
    out.telemetry = {
      endpoint: optionalString(t, "endpoint", "telemetry"),
      username: optionalString(t, "username", "telemetry"),
      password: optionalString(t, "password", "telemetry"),
      exportIntervalMs: t.exportIntervalMs !== undefined ? parseTimeoutMs(t.exportIntervalMs, "telemetry.exportIntervalMs") : undefined,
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
      throw new Error(`failed to read token file ${filePath}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    return undefined;
  }
}

interface ServiceAccountMaterial {
  clientEmail?: string;
  privateKeyPem?: string;
}

/**
 * Parse service-account material from a JSON string (or a PEM string).
 * Error messages carry no key material.
 */
function parseServiceAccountMaterial(raw: string, source: string): ServiceAccountMaterial {
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`config error: ${source} must be valid service-account JSON`);
    }
    if (!isRecord(parsed)) throw new Error(`config error: ${source} must be valid service-account JSON`);
    const email = typeof parsed.client_email === "string" && parsed.client_email !== "" ? parsed.client_email : undefined;
    const pemRaw = typeof parsed.private_key === "string" ? parsed.private_key : undefined;
    // JSON transport often carries literal "\n" escapes inside the PEM.
    const privateKeyPem = pemRaw !== undefined ? (pemRaw.includes("\\n") ? pemRaw.replaceAll("\\n", "\n") : pemRaw) : undefined;
    return { clientEmail: email, privateKeyPem: nonEmpty(privateKeyPem) };
  }
  if (trimmed.includes("PRIVATE KEY")) {
    return { privateKeyPem: trimmed.includes("\\n") ? trimmed.replaceAll("\\n", "\n") : trimmed };
  }
  throw new Error(`config error: ${source} must be service-account JSON or a PEM private key`);
}

function readServiceAccountKeyFile(filePath: string | undefined): ServiceAccountMaterial {
  if (!filePath) return {};
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(
      `failed to read GCP service account key file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return parseServiceAccountMaterial(content, `service account key file ${filePath}`);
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
        { cause: err },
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

  // Gateway tenant assertion keyring (ENC-1031). Kids default to the
  // gateway's own defaults (CAC_ASSERTION_KID=k1, _PREVIOUS=k0) so the
  // two sides agree unless an operator renames on both.
  const assertionSecret = nonEmpty(env.CAC_ASSERTION_SECRET) ?? file.http?.assertionSecret;
  const assertionSecretPrevious =
    nonEmpty(env.CAC_ASSERTION_SECRET_PREVIOUS) ?? file.http?.assertionSecretPrevious;
  const assertionKid = nonEmpty(env.CAC_ASSERTION_KID) ?? file.http?.assertionKid ?? "k1";
  const assertionKidPrevious =
    nonEmpty(env.CAC_ASSERTION_KID_PREVIOUS) ?? file.http?.assertionKidPrevious ?? "k0";

  // Break-glass bearer mode (ENC-1044): one enum value, same shape in
  // the env var and the cac.json field. Any other value is a config
  // error, never a silent default, because this mode decides whether a
  // credential path lives. Unset falls back to the cac.json field,
  // then to "allow".
  const breakglassModeRaw =
    nonEmpty(env.CAC_BREAKGLASS_BEARER_MODE) ?? file.http?.breakglassBearerMode;
  if (breakglassModeRaw !== undefined && breakglassModeRaw !== "retire" && breakglassModeRaw !== "allow") {
    throw new Error(
      'config error: CAC_BREAKGLASS_BEARER_MODE must be "retire" or "allow"',
    );
  }
  const breakglassBearerMode: "allow" | "retire" = breakglassModeRaw ?? "allow";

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
      ? parseOverrideUids(env.CAC_ENTITLEMENT_OVERRIDE_UIDS, "CAC_ENTITLEMENT_OVERRIDE_UIDS")
      : (file.entitlement?.overrideUids !== undefined
          ? parseOverrideUids(file.entitlement.overrideUids, "entitlement.overrideUids")
          : []);

  const spriteReaperIntervalMs =
    env.CAC_SPRITE_REAPER_INTERVAL_MS !== undefined && env.CAC_SPRITE_REAPER_INTERVAL_MS !== ""
      ? parseTimeoutMs(env.CAC_SPRITE_REAPER_INTERVAL_MS, "CAC_SPRITE_REAPER_INTERVAL_MS")
      : (file.providers?.sprites?.reaperIntervalMs ?? 60_000);

  const spriteReaperGraceMs =
    env.CAC_SPRITE_REAPER_GRACE_MS !== undefined && env.CAC_SPRITE_REAPER_GRACE_MS !== ""
      ? parseTimeoutMs(env.CAC_SPRITE_REAPER_GRACE_MS, "CAC_SPRITE_REAPER_GRACE_MS")
      : (file.providers?.sprites?.reaperGraceMs ?? 600_000);

  const spriteReaperEnabled = envEnabledFlag(
    env.CAC_SPRITE_REAPER_ENABLED,
    file.providers?.sprites?.reaperEnabled,
  );

  const zombieStaleMs =
    env.CAC_SPRITE_ZOMBIE_STALE_MS !== undefined && env.CAC_SPRITE_ZOMBIE_STALE_MS !== ""
      ? parseTimeoutMs(env.CAC_SPRITE_ZOMBIE_STALE_MS, "CAC_SPRITE_ZOMBIE_STALE_MS")
      : (file.providers?.sprites?.zombieStaleMs ?? 24 * 60 * 60 * 1000);

  const spriteCheckpointEnabled = envEnabledFlag(
    env.CAC_SPRITE_CHECKPOINT_ENABLED,
    file.providers?.sprites?.checkpointEnabled,
  );

  const firebaseProjectId = nonEmpty(env.CAC_FIREBASE_PROJECT_ID) ?? file.firebase?.projectId ?? "enclave-497101";
  const firebaseWebApiKey =
    nonEmpty(env.CAC_FIREBASE_WEB_API_KEY) ?? file.firebase?.webApiKey ?? "AIzaSyD7TJ5IX-uF4w7qiDx5EgX_Tas4LNJylJ0";
  // The project id binds the Firebase ID-token verifier: it is the
  // expected audience and part of the expected issuer for every token
  // the daemon accepts. Restrict it to the project-id charset (one
  // lowercase label: letters, digits, hyphens) so a configured value
  // cannot smuggle separators into that binding.
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(firebaseProjectId)) {
    throw new Error(
      "config error: firebase projectId must be lowercase letters, digits, and hyphens (CAC_FIREBASE_PROJECT_ID / firebase.projectId)",
    );
  }

  // Server-side Google sign-in (ENC-1045): the OAuth client id and
  // secret resolve env over file, the redirect URI defaults to the
  // production dashboard callback. The URI lands in a redirect target,
  // so it must parse as an https URL (http only for loopback staging).
  const googleOidcRedirectUri =
    nonEmpty(env.CAC_GOOGLE_OIDC_REDIRECT_URI) ??
    file.googleOidc?.redirectUri ??
    "https://cac.enclave-app.com/auth/google/callback";
  let redirectOrigin: URL;
  try {
    redirectOrigin = new URL(googleOidcRedirectUri);
  } catch {
    throw new Error("config error: googleOidc redirectUri must be a valid URL (CAC_GOOGLE_OIDC_REDIRECT_URI)");
  }
  const redirectIsLoopbackHttp =
    redirectOrigin.protocol === "http:" &&
    (redirectOrigin.hostname === "localhost" || redirectOrigin.hostname === "127.0.0.1");
  if (redirectOrigin.protocol !== "https:" && !redirectIsLoopbackHttp) {
    throw new Error(
      "config error: googleOidc redirectUri must be https (http only for loopback) (CAC_GOOGLE_OIDC_REDIRECT_URI)",
    );
  }

  const gcpKeyFile = nonEmpty(env.CAC_GCP_SERVICE_ACCOUNT_KEY_FILE) ?? file.gcp?.serviceAccountKeyFile;
  const gcpKeyJsonRaw = nonEmpty(env.CAC_GCP_SERVICE_ACCOUNT_KEY_JSON) ?? file.gcp?.serviceAccountKeyJson;
  const gcpFromJson: ServiceAccountMaterial = gcpKeyJsonRaw
    ? parseServiceAccountMaterial(gcpKeyJsonRaw, "CAC_GCP_SERVICE_ACCOUNT_KEY_JSON")
    : {};
  const gcpFromFile: ServiceAccountMaterial =
    !gcpFromJson.privateKeyPem && gcpKeyFile ? readServiceAccountKeyFile(gcpKeyFile) : {};
  const gcpFromPemEnv: ServiceAccountMaterial =
    !gcpFromJson.privateKeyPem && !gcpFromFile.privateKeyPem && nonEmpty(env.CAC_GCP_SERVICE_ACCOUNT_PRIVATE_KEY_PEM)
      ? parseServiceAccountMaterial(env.CAC_GCP_SERVICE_ACCOUNT_PRIVATE_KEY_PEM as string, "CAC_GCP_SERVICE_ACCOUNT_PRIVATE_KEY_PEM")
      : {};
  const gcpPrivateKeyPem = gcpFromJson.privateKeyPem ?? gcpFromFile.privateKeyPem ?? gcpFromPemEnv.privateKeyPem;
  const gcpSecretManagerProjectId =
    nonEmpty(env.CAC_GCP_SECRET_MANAGER_PROJECT_ID) ?? file.gcp?.secretManagerProjectId ?? firebaseProjectId;
  const gcpServiceAccountEmail =
    nonEmpty(env.CAC_GCP_SERVICE_ACCOUNT_EMAIL) ??
    file.gcp?.serviceAccountEmail ??
    gcpFromJson.clientEmail ??
    gcpFromFile.clientEmail;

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

  // Metering rate card (ENC-810): cac.json section over the zero-price
  // default; CAC_RATE_CARD_JSON replaces the whole card when set.
  let rateCard: RateCard = {
    version: file.metering?.rateCardVersion ?? DEFAULT_RATE_CARD.version,
    currency: file.metering?.currency ?? DEFAULT_RATE_CARD.currency,
    perMinuteMicros: { ...DEFAULT_RATE_CARD.perMinuteMicros, ...file.metering?.providers },
  };
  const rateCardJsonRaw = nonEmpty(env.CAC_RATE_CARD_JSON);
  if (rateCardJsonRaw !== undefined) {
    let parsedCard: unknown;
    try {
      parsedCard = JSON.parse(rateCardJsonRaw);
    } catch {
      throw new Error("config error: CAC_RATE_CARD_JSON must be a JSON object rate card");
    }
    rateCard = validateRateCard(parsedCard, "CAC_RATE_CARD_JSON");
  }

  // Event-log growth budgets (ENC-812): env over cac.json `storage`;
  // absent on both means unlimited (the mechanism ships off).
  const tenantEventBudgetBytes =
    env.CAC_TENANT_EVENT_BUDGET_BYTES !== undefined && env.CAC_TENANT_EVENT_BUDGET_BYTES !== ""
      ? parsePositiveBytes(env.CAC_TENANT_EVENT_BUDGET_BYTES, "CAC_TENANT_EVENT_BUDGET_BYTES")
      : file.storage?.tenantEventBudgetBytes;
  const maxEventBytes =
    env.CAC_MAX_EVENT_BYTES !== undefined && env.CAC_MAX_EVENT_BYTES !== ""
      ? parsePositiveBytes(env.CAC_MAX_EVENT_BYTES, "CAC_MAX_EVENT_BYTES")
      : file.storage?.maxEventBytes;

  const telemetryExportIntervalMs =
    env.CAC_OTLP_EXPORT_INTERVAL_MS !== undefined && env.CAC_OTLP_EXPORT_INTERVAL_MS !== ""
      ? parseTimeoutMs(env.CAC_OTLP_EXPORT_INTERVAL_MS, "CAC_OTLP_EXPORT_INTERVAL_MS")
      : (file.telemetry?.exportIntervalMs ?? 30_000);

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
        reaperIntervalMs: spriteReaperIntervalMs,
        reaperGraceMs: spriteReaperGraceMs,
        reaperEnabled: spriteReaperEnabled,
        zombieStaleMs,
        checkpointEnabled: spriteCheckpointEnabled,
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
      assertionSecret,
      assertionSecretPrevious,
      assertionKid,
      assertionKidPrevious,
      breakglassBearerMode,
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
      oauthClientId: nonEmpty(env.CAC_GITHUB_OAUTH_CLIENT_ID) ?? file.github?.oauthClientId,
      oauthClientSecret: nonEmpty(env.CAC_GITHUB_OAUTH_CLIENT_SECRET) ?? file.github?.oauthClientSecret,
      oauthStateSecret: nonEmpty(env.CAC_GITHUB_OAUTH_STATE_SECRET) ?? file.github?.oauthStateSecret,
      webhookSecret: nonEmpty(env.CAC_GITHUB_WEBHOOK_SECRET) ?? file.github?.webhookSecret,
      oauthCallbackOrigin: nonEmpty(env.CAC_GITHUB_OAUTH_CALLBACK_ORIGIN) ?? file.github?.oauthCallbackOrigin ?? DEFAULT_GITHUB_OAUTH_CALLBACK_ORIGIN,
      apiUrl: (nonEmpty(env.CAC_GITHUB_API_URL) ?? file.github?.apiUrl ?? "https://api.github.com").replace(/\/$/, ""),
      environmentRepos: envReposOverride ?? file.github?.environmentRepos ?? {},
    },
    firebase: {
      projectId: firebaseProjectId,
      webApiKey: firebaseWebApiKey,
    },
    googleOidc: {
      clientId: nonEmpty(env.CAC_GOOGLE_OIDC_CLIENT_ID) ?? file.googleOidc?.clientId,
      clientSecret: nonEmpty(env.CAC_GOOGLE_OIDC_CLIENT_SECRET) ?? file.googleOidc?.clientSecret,
      redirectUri: googleOidcRedirectUri,
    },
    gcp: {
      secretManagerProjectId: gcpSecretManagerProjectId,
      serviceAccountEmail: gcpServiceAccountEmail,
      serviceAccountKeyJson: gcpKeyJsonRaw,
      serviceAccountKeyFile: gcpKeyFile,
      serviceAccountPrivateKeyPem: gcpPrivateKeyPem,
    },
    metering: rateCard,
    usageLedger: {
      url: nonEmpty(env.CAC_USAGE_LEDGER_URL) ?? file.usageLedger?.url,
      callerEmail: nonEmpty(env.CAC_USAGE_LEDGER_CALLER_EMAIL) ?? file.usageLedger?.callerEmail,
      callerPrivateKeyPem: nonEmpty(env.CAC_USAGE_LEDGER_CALLER_PRIVATE_KEY_PEM) ?? file.usageLedger?.callerPrivateKeyPem,
      maxLivePerTenant: file.usageLedger?.maxLivePerTenant,
      maxLifetimeMs: file.usageLedger?.maxLifetimeMs,
      estimatedLifetimeMs: file.usageLedger?.estimatedLifetimeMs,
      timeoutMs: file.usageLedger?.timeoutMs,
    },
    storage: {
      tenantEventBudgetBytes,
      maxEventBytes,
    },
    telemetry: {
      endpoint: nonEmpty(env.CAC_OTLP_ENDPOINT) ?? file.telemetry?.endpoint,
      username: nonEmpty(env.CAC_OTLP_USERNAME) ?? file.telemetry?.username,
      password: nonEmpty(env.CAC_OTLP_PASSWORD) ?? file.telemetry?.password,
      exportIntervalMs: telemetryExportIntervalMs,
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
        reaperIntervalMs: cfg.providers.sprites.reaperIntervalMs,
        reaperGraceMs: cfg.providers.sprites.reaperGraceMs,
        reaperEnabled: cfg.providers.sprites.reaperEnabled,
        zombieStaleMs: cfg.providers.sprites.zombieStaleMs,
        checkpointEnabled: cfg.providers.sprites.checkpointEnabled,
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
      assertionSecret: maskSecret(cfg.http.assertionSecret),
      assertionSecretPrevious: maskSecret(cfg.http.assertionSecretPrevious),
      assertionKid: cfg.http.assertionKid,
      assertionKidPrevious: cfg.http.assertionKidPrevious,
      breakglassBearerMode: cfg.http.breakglassBearerMode,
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
      oauthClientId: cfg.github.oauthClientId ?? null,
      oauthClientSecret: maskSecret(cfg.github.oauthClientSecret),
      oauthStateSecret: maskSecret(cfg.github.oauthStateSecret),
      webhookSecret: maskSecret(cfg.github.webhookSecret),
      oauthCallbackOrigin: cfg.github.oauthCallbackOrigin,
      apiUrl: cfg.github.apiUrl,
      environmentRepos: cfg.github.environmentRepos,
    },
    firebase: {
      projectId: cfg.firebase.projectId,
      webApiKey: cfg.firebase.webApiKey,
    },
    googleOidc: {
      clientId: cfg.googleOidc.clientId ?? null,
      clientSecret: maskSecret(cfg.googleOidc.clientSecret),
      redirectUri: cfg.googleOidc.redirectUri,
    },
    gcp: {
      secretManagerProjectId: cfg.gcp.secretManagerProjectId ?? null,
      serviceAccountEmail: cfg.gcp.serviceAccountEmail ?? null,
      serviceAccountKeyJson: maskSecret(cfg.gcp.serviceAccountKeyJson),
      serviceAccountKeyFile: cfg.gcp.serviceAccountKeyFile ?? null,
      serviceAccountPrivateKeyPem: maskSecret(cfg.gcp.serviceAccountPrivateKeyPem),
    },
    usageLedger: {
      url: cfg.usageLedger.url ?? null,
      callerEmail: cfg.usageLedger.callerEmail ?? null,
      callerPrivateKeyPem: maskSecret(cfg.usageLedger.callerPrivateKeyPem),
      maxLivePerTenant: cfg.usageLedger.maxLivePerTenant ?? null,
      maxLifetimeMs: cfg.usageLedger.maxLifetimeMs ?? null,
      estimatedLifetimeMs: cfg.usageLedger.estimatedLifetimeMs ?? null,
      timeoutMs: cfg.usageLedger.timeoutMs ?? null,
    },
    metering: {
      version: cfg.metering.version,
      currency: cfg.metering.currency,
      perMinuteMicros: cfg.metering.perMinuteMicros,
    },
    storage: {
      tenantEventBudgetBytes: cfg.storage.tenantEventBudgetBytes ?? null,
      maxEventBytes: cfg.storage.maxEventBytes ?? null,
    },
    telemetry: {
      endpoint: cfg.telemetry.endpoint ?? null,
      username: cfg.telemetry.username ?? null,
      password: maskSecret(cfg.telemetry.password),
      exportIntervalMs: cfg.telemetry.exportIntervalMs,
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
