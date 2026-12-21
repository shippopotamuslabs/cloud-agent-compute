// Workstream 2: cac.json configuration file support, env overrides, and --print-config redaction.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatRedactedConfig, loadConfig } from "../src/config.js";

const execFileAsync = promisify(execFile);
const DAEMON_ENTRY = fileURLToPath(new URL("../src/index.js", import.meta.url));

test("loadConfig without file preserves defaults and env-only behavior", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-empty-"));
  try {
    const cfg = loadConfig({ cwd, env: {} });
    assert.equal(cfg.configFile, null);
    assert.equal(cfg.dataDir, join(cwd, ".data"));
    assert.equal(cfg.tenantId, "default");
    assert.equal(cfg.noStdio, false);
    assert.equal(cfg.broker.type, "local");
    assert.equal(cfg.providers.sprites.apiUrl, "https://api.sprites.dev");
    assert.equal(cfg.providers.sprites.token, undefined);
    assert.equal(cfg.providers.sprites.reaperIntervalMs, 60_000);
    assert.equal(cfg.providers.sprites.reaperGraceMs, 600_000);
    assert.equal(cfg.providers.sprites.reaperEnabled, true);
    assert.equal(cfg.providers.sprites.zombieStaleMs, 24 * 60 * 60 * 1000);
    assert.equal(cfg.http.port, 8734);
    assert.equal(cfg.http.host, undefined);
    assert.equal(cfg.http.dashboardPassword, undefined);
    assert.equal(cfg.http.mcpPassword, undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("loadConfig loads ./cac.json and CAC_CONFIG, and throws if CAC_CONFIG is missing", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-file-"));
  try {
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({
        dataDir: "/var/cac",
        tenantId: "acme",
        noStdio: true,
        broker: {
          type: "cloudflare",
          cloudflare: {
            accountId: "acct-file",
            queueId: "q-file",
            dlqId: "dlq-file",
            apiToken: "cf-secret-from-file",
          },
        },
        providers: {
          sprites: {
            token: "sprites-secret-from-file",
            apiUrl: "http://127.0.0.1:9999/",
          },
        },
        http: {
          host: "0.0.0.0",
          port: 9001,
          dashboardPassword: "dash-file-password",
          mcpPassword: "mcp-file-password",
        },
      }),
    );

    const fromDefault = loadConfig({ cwd, env: {} });
    assert.equal(fromDefault.configFile, join(cwd, "cac.json"));
    assert.equal(fromDefault.dataDir, "/var/cac");
    assert.equal(fromDefault.tenantId, "acme");
    assert.equal(fromDefault.noStdio, true);
    assert.equal(fromDefault.broker.type, "cloudflare");
    assert.equal(fromDefault.broker.cloudflare.accountId, "acct-file");
    assert.equal(fromDefault.broker.cloudflare.queueId, "q-file");
    assert.equal(fromDefault.broker.cloudflare.dlqId, "dlq-file");
    assert.equal(fromDefault.broker.cloudflare.apiToken, "cf-secret-from-file");
    assert.equal(fromDefault.providers.sprites.token, "sprites-secret-from-file");
    assert.equal(fromDefault.providers.sprites.apiUrl, "http://127.0.0.1:9999");
    assert.equal(fromDefault.http.host, "0.0.0.0");
    assert.equal(fromDefault.http.port, 9001);
    assert.equal(fromDefault.http.dashboardPassword, "dash-file-password");
    assert.equal(fromDefault.http.mcpPassword, "mcp-file-password");

    // Explicit CAC_CONFIG path overrides ./cac.json
    const customPath = join(cwd, "custom.json");
    writeFileSync(customPath, JSON.stringify({ tenantId: "custom", http: { port: 7777 } }));
    const fromCustom = loadConfig({ cwd, env: { CAC_CONFIG: "custom.json" } });
    assert.equal(fromCustom.configFile, customPath);
    assert.equal(fromCustom.tenantId, "custom");
    assert.equal(fromCustom.http.port, 7777);

    // Missing explicit CAC_CONFIG throws clearly
    assert.throws(() => loadConfig({ cwd, env: { CAC_CONFIG: "missing.json" } }), /config file not found/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("env vars override cac.json values and deprecated password names warn", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-override-"));
  try {
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({
        dataDir: "/file-data",
        tenantId: "file-tenant",
        noStdio: true,
        broker: {
          type: "cloudflare",
          cloudflare: { accountId: "acct-file", queueId: "q-file", dlqId: "dlq-file", apiToken: "cf-file" },
        },
        providers: {
          sprites: { token: "sp-file", apiUrl: "https://file.sprites.example" },
        },
        http: { host: "0.0.0.0", port: 9000, dashboardPassword: "dash-file", mcpPassword: "mcp-file" },
      }),
    );

    const warnings: string[] = [];
    const overridden = loadConfig({
      cwd,
      warn: (m) => warnings.push(m),
      env: {
        CAC_DATA_DIR: "/env-data",
        CAC_TENANT_ID: "env-tenant",
        CAC_NO_STDIO: "0",
        CAC_BROKER: "local",
        CAC_CF_ACCOUNT_ID: "acct-env",
        CAC_CF_QUEUE_ID: "q-env",
        CAC_CF_DLQ_ID: "dlq-env",
        CAC_CF_API_TOKEN: "cf-env",
        SPRITES_TOKEN: "sp-env",
        CAC_SPRITES_API_URL: "https://env.sprites.example",
        CAC_DASHBOARD_HOST: "127.0.0.1",
        CAC_DASHBOARD_PORT: "8888",
        CAC_DASHBOARD_TOKEN: "dash-deprecated-env",
        CAC_MCP_PASSWORD: "mcp-new-env",
        CAC_MCP_TOKEN: "mcp-deprecated-ignored",
      },
    });

    assert.equal(overridden.dataDir, "/env-data");
    assert.equal(overridden.tenantId, "env-tenant");
    assert.equal(overridden.noStdio, false);
    assert.equal(overridden.broker.type, "local");
    assert.equal(overridden.broker.cloudflare.accountId, "acct-env");
    assert.equal(overridden.broker.cloudflare.queueId, "q-env");
    assert.equal(overridden.broker.cloudflare.dlqId, "dlq-env");
    assert.equal(overridden.broker.cloudflare.apiToken, "cf-env");
    assert.equal(overridden.providers.sprites.token, "sp-env");
    assert.equal(overridden.providers.sprites.apiUrl, "https://env.sprites.example");
    assert.equal(overridden.http.host, "127.0.0.1");
    assert.equal(overridden.http.port, 8888);
    assert.equal(overridden.http.dashboardPassword, "dash-deprecated-env");
    assert.equal(overridden.http.mcpPassword, "mcp-new-env");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /CAC_DASHBOARD_TOKEN/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("formatRedactedConfig masks all secrets and --print-config exits cleanly without side effects", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-print-"));
  try {
    const cfgPath = join(cwd, "cac.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        tenantId: "print-tenant",
        broker: {
          type: "cloudflare",
          cloudflare: { accountId: "acct-1", queueId: "q-1", apiToken: "SUPER-SECRET-CF" },
        },
        providers: {
          sprites: { token: "SUPER-SECRET-SPRITES" },
        },
        http: {
          port: 8734,
          dashboardPassword: "SUPER-SECRET-DASH",
        },
      }),
    );

    const cfg = loadConfig({ cwd, env: { CAC_CONFIG: cfgPath } });
    const redacted = formatRedactedConfig(cfg);
    const serialized = JSON.stringify(redacted);
    assert.doesNotMatch(serialized, /SUPER-SECRET/);
    assert.equal((redacted.broker as any).cloudflare.apiToken, "***");
    assert.equal((redacted.providers as any).sprites.token, "***");
    assert.equal((redacted.http as any).dashboardPassword, "***");
    assert.equal((redacted.http as any).mcpPassword, null);

    const cleanEnv = { ...process.env };
    for (const k of [
      "CAC_DATA_DIR",
      "CAC_TENANT_ID",
      "CAC_BROKER",
      "CAC_CF_API_TOKEN",
      "CAC_CF_TOKEN_FILE",
      "CAC_CF_ACCOUNT_ID",
      "CAC_CF_QUEUE_ID",
      "CAC_CF_DLQ_ID",
      "SPRITES_TOKEN",
      "CAC_SPRITES_TOKEN",
      "CAC_SPRITES_TOKEN_FILE",
      "CAC_DASHBOARD_PASSWORD",
      "CAC_DASHBOARD_TOKEN",
      "CAC_MCP_PASSWORD",
      "CAC_MCP_TOKEN",
    ]) {
      delete cleanEnv[k];
    }

    const { stdout } = await execFileAsync(process.execPath, [DAEMON_ENTRY, "--print-config"], {
      cwd,
      env: { ...cleanEnv, CAC_CONFIG: cfgPath, CAC_MCP_PASSWORD: "SUPER-SECRET-MCP-ENV" },
    });
    assert.doesNotMatch(stdout, /SUPER-SECRET/);
    const printed = JSON.parse(stdout);
    assert.equal(printed.tenantId, "print-tenant");
    assert.equal(printed.broker.cloudflare.apiToken, "***");
    assert.equal(printed.providers.sprites.token, "***");
    assert.equal(printed.http.dashboardPassword, "***");
    assert.equal(printed.http.mcpPassword, "***");
    assert.equal(existsSync(join(cwd, ".data")), false, "--print-config must not create .data");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("sprite reaper config: file form, env overrides, validation, and redacted print (ENC-809)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-reaper-"));
  try {
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({
        providers: {
          sprites: { reaperIntervalMs: 1234, reaperGraceMs: 5678, reaperEnabled: false, zombieStaleMs: 43_200_000 },
        },
      }),
    );
    const fromFile = loadConfig({ cwd, env: {} });
    assert.equal(fromFile.providers.sprites.reaperIntervalMs, 1234);
    assert.equal(fromFile.providers.sprites.reaperGraceMs, 5678);
    assert.equal(fromFile.providers.sprites.reaperEnabled, false);
    assert.equal(fromFile.providers.sprites.zombieStaleMs, 43_200_000);

    const overridden = loadConfig({
      cwd,
      env: {
        CAC_SPRITE_REAPER_INTERVAL_MS: "2222",
        CAC_SPRITE_REAPER_GRACE_MS: "3333",
        CAC_SPRITE_REAPER_ENABLED: "1",
        CAC_SPRITE_ZOMBIE_STALE_MS: "7777",
      },
    });
    assert.equal(overridden.providers.sprites.reaperIntervalMs, 2222);
    assert.equal(overridden.providers.sprites.reaperGraceMs, 3333);
    assert.equal(overridden.providers.sprites.reaperEnabled, true);
    assert.equal(overridden.providers.sprites.zombieStaleMs, 7777);

    const disabled = loadConfig({ cwd, env: { CAC_SPRITE_REAPER_ENABLED: "0" } });
    assert.equal(disabled.providers.sprites.reaperEnabled, false);

    const redacted = formatRedactedConfig(overridden) as any;
    assert.equal(redacted.providers.sprites.reaperIntervalMs, 2222);
    assert.equal(redacted.providers.sprites.reaperGraceMs, 3333);
    assert.equal(redacted.providers.sprites.reaperEnabled, true);
    assert.equal(redacted.providers.sprites.zombieStaleMs, 7777);

    // Config-layer floor goes through the shared timeout parser (>= 1ms).
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_SPRITE_REAPER_INTERVAL_MS: "abc" } }),
      /config error: CAC_SPRITE_REAPER_INTERVAL_MS/,
    );
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_SPRITE_REAPER_GRACE_MS: "0" } }),
      /config error: CAC_SPRITE_REAPER_GRACE_MS/,
    );
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_SPRITE_ZOMBIE_STALE_MS: "0" } }),
      /config error: CAC_SPRITE_ZOMBIE_STALE_MS/,
    );
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ providers: { sprites: { reaperGraceMs: 0 } } }),
    );
    assert.throws(() => loadConfig({ cwd, env: {} }), /config error: providers\.sprites\.reaperGraceMs/);
    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ providers: { sprites: { zombieStaleMs: 0 } } }),
    );
    assert.throws(() => loadConfig({ cwd, env: {} }), /config error: providers\.sprites\.zombieStaleMs/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("sprite checkpoint kill-switch: default on, file form, env overrides, validation, redacted print (ENC-1080)", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-checkpoint-"));
  try {
    assert.equal(loadConfig({ cwd, env: {} }).providers.sprites.checkpointEnabled, true);

    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ providers: { sprites: { checkpointEnabled: false } } }),
    );
    assert.equal(loadConfig({ cwd, env: {} }).providers.sprites.checkpointEnabled, false);
    assert.equal(loadConfig({ cwd, env: { CAC_SPRITE_CHECKPOINT_ENABLED: "0" } }).providers.sprites.checkpointEnabled, false);
    assert.equal(loadConfig({ cwd, env: { CAC_SPRITE_CHECKPOINT_ENABLED: "1" } }).providers.sprites.checkpointEnabled, true);

    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ providers: { sprites: { checkpointEnabled: true } } }),
    );
    assert.equal(loadConfig({ cwd, env: { CAC_SPRITE_CHECKPOINT_ENABLED: "0" } }).providers.sprites.checkpointEnabled, false);
    const redacted = formatRedactedConfig(loadConfig({ cwd, env: {} })) as any;
    assert.equal(redacted.providers.sprites.checkpointEnabled, true);

    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({ providers: { sprites: { checkpointEnabled: "yes" } } }),
    );
    assert.throws(
      () => loadConfig({ cwd, env: {} }),
      /config error: providers\.sprites\.checkpointEnabled must be a boolean/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("googleOidc resolves env over file, defaults the redirect URI, and masks the secret", () => {
  const cwd = mkdtempSync(join(tmpdir(), "cac-cfg-oidc-"));
  try {
    // Unconfigured: no id or secret, production redirect default.
    const bare = loadConfig({ cwd, env: {} });
    assert.equal(bare.googleOidc.clientId, undefined);
    assert.equal(bare.googleOidc.clientSecret, undefined);
    assert.equal(bare.googleOidc.redirectUri, "https://cac.enclave-app.com/auth/google/callback");

    writeFileSync(
      join(cwd, "cac.json"),
      JSON.stringify({
        googleOidc: {
          clientId: "file-client-id",
          clientSecret: "file-client-secret",
          redirectUri: "https://staging.example.test/auth/google/callback",
        },
      }),
    );
    const fromFile = loadConfig({ cwd, env: {} });
    assert.equal(fromFile.googleOidc.clientId, "file-client-id");
    assert.equal(fromFile.googleOidc.clientSecret, "file-client-secret");
    assert.equal(fromFile.googleOidc.redirectUri, "https://staging.example.test/auth/google/callback");

    const overridden = loadConfig({
      cwd,
      env: { CAC_GOOGLE_OIDC_CLIENT_ID: "env-client-id", CAC_GOOGLE_OIDC_CLIENT_SECRET: "env-client-secret" },
    });
    assert.equal(overridden.googleOidc.clientId, "env-client-id");
    assert.equal(overridden.googleOidc.clientSecret, "env-client-secret");

    // The redacted print carries the public id and masks the secret.
    const redacted = formatRedactedConfig(overridden) as any;
    assert.equal(redacted.googleOidc.clientId, "env-client-id");
    assert.equal(redacted.googleOidc.clientSecret, "***");
    assert.doesNotMatch(JSON.stringify(redacted), /env-client-secret/);

    // A non-https redirect URI (beyond loopback) is a config error.
    assert.throws(
      () => loadConfig({ cwd, env: { CAC_GOOGLE_OIDC_REDIRECT_URI: "http://evil.example.test/cb" } }),
      /config error: googleOidc redirectUri/,
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
