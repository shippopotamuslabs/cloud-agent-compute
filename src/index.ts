// Daemon entrypoint: `node dist/src/index.js` serves the MCP tool surface on
// stdio. Configuration loads from cac.json (or CAC_CONFIG) when present, with
// environment variables overriding file values. Data lives under dataDir
// (CAC_DATA_DIR, default ./.data).
// Providers: sprites activates only when a Sprites token is configured.
// The local provider runs sessions on this host, so in service mode
// (noStdio, i.e. network-exposed) it is disabled unless
// CAC_ENABLE_LOCAL_PROVIDER=1 opts back in.
//
// Dashboard (Phase 2): if CAC_DASHBOARD_PASSWORD (or deprecated
// CAC_DASHBOARD_TOKEN, or http.dashboardPassword in cac.json) is set, a
// read-only HTTP dashboard is served on port 8734 (loopback by default).
// No password => no dashboard listener at all. Open it in a browser via
//   http://127.0.0.1:8734/?token=<CAC_DASHBOARD_PASSWORD>
// (the password is exchanged for an HttpOnly cookie and stripped from the URL).

import { readFileSync } from "node:fs";
import { Daemon } from "./daemon.js";
import { Telemetry } from "./telemetry.js";
import { McpServer } from "./mcp.js";
import { startDashboard, type RunningDashboard } from "./dashboard.js";
import { CloudflareQueuesBroker } from "./cf-broker.js";
import { formatRedactedConfig, loadConfig, type CacConfig } from "./config.js";
import { FirebaseIdTokenVerifier } from "./firebase-auth.js";
import { FirebaseIdpExchanger, GoogleOidcFlow } from "./google-oidc.js";
import { assertionKeyringFromConfig } from "./tenant-assertion.js";
import { EntitlementGate, HttpEntitlementClient } from "./entitlement.js";
import { SecretManagerClient, type SecretManagerLike } from "./secret-manager.js";
import { assertGitHubOAuthSecretManager } from "./github-oauth.js";
import { GITHUB_APP_KEY_SECRET } from "./vault.js";
import { HttpUsageLedgerClient, ServiceAccountIdTokenProvider, UsageLedgerGate } from "./usage-ledger.js";
import type { Broker } from "./broker.js";

function buildBroker(cfg: CacConfig): { broker: Broker | undefined; label: string } {
  if (cfg.broker.type !== "cloudflare") return { broker: undefined, label: "local" };
  const { apiToken: token, accountId, queueId, dlqId } = cfg.broker.cloudflare;
  if (!token || !accountId || !queueId) {
    throw new Error(
      "CAC_BROKER=cloudflare requires CAC_CF_API_TOKEN (or CAC_CF_TOKEN_FILE), CAC_CF_ACCOUNT_ID and CAC_CF_QUEUE_ID",
    );
  }
  return {
    broker: new CloudflareQueuesBroker({
      accountId,
      queueId,
      dlqId,
      token,
    }),
    label: "cloudflare-queues",
  };
}

let packageVersion = "0.0.0";
try {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
  if (typeof pkg.version === "string" && pkg.version) packageVersion = pkg.version;
} catch {
  /* package.json unavailable */
}

const cfg = loadConfig();

if (process.argv.includes("--print-config")) {
  process.stdout.write(JSON.stringify(formatRedactedConfig(cfg), null, 2) + "\n");
  process.exit(0);
}

const { broker, label: brokerLabel } = buildBroker(cfg);
const localProviderEnabled = !cfg.noStdio || process.env.CAC_ENABLE_LOCAL_PROVIDER === "1";
// ENC-800: Firebase verification and the tenant entitlement gate. With no
// entitlement URL configured the gate fails closed for tenant principals
// (tenants stay unentitled until CAC_ENTITLEMENT_URL is set); the owner
// break-glass paths (stdio, dashboard password, MCP bearer) are unchanged.
const firebaseVerifier = new FirebaseIdTokenVerifier({ projectId: cfg.firebase.projectId });
// ENC-1045: server-side Google sign-in. The flow exists only when the
// OAuth client id and secret both resolve (production carries them in
// Fly secrets); unconfigured, the OIDC routes 404 and the dashboard
// keeps the password and Firebase exchange paths. The IdP exchanger
// uses the registered web app's API key, a public identifier.
const googleOidc =
  cfg.googleOidc.clientId && cfg.googleOidc.clientSecret
    ? new GoogleOidcFlow({
        clientId: cfg.googleOidc.clientId,
        clientSecret: cfg.googleOidc.clientSecret,
        redirectUri: cfg.googleOidc.redirectUri,
        firebaseVerifier,
        exchanger: new FirebaseIdpExchanger({
          apiKey: cfg.firebase.webApiKey,
          requestUri: new URL(cfg.googleOidc.redirectUri).origin,
        }),
      })
    : undefined;
process.stderr.write(`[cac] dashboard google sign-in: ${googleOidc ? "server-side OIDC configured" : "unconfigured"}\n`);
const entitlementGate = new EntitlementGate({
  client: cfg.entitlement.url
    ? new HttpEntitlementClient(cfg.entitlement.url, {
        token: cfg.entitlement.token,
        timeoutMs: cfg.entitlement.timeoutMs,
      })
    : undefined,
  overrideUids: cfg.entitlement.overrideUids,
  cacheTtlMs: cfg.entitlement.cacheTtlMs,
});
// ENC-807: Secret Manager wires in only when fully configured.
// Partial configuration stays unconfigured (today's tenant behavior).
const secretManager: SecretManagerLike | undefined =
  cfg.gcp.secretManagerProjectId && cfg.gcp.serviceAccountEmail && cfg.gcp.serviceAccountPrivateKeyPem
    ? new SecretManagerClient({
        projectId: cfg.gcp.secretManagerProjectId,
        clientEmail: cfg.gcp.serviceAccountEmail,
        privateKeyPem: cfg.gcp.serviceAccountPrivateKeyPem,
      })
    : undefined;
// ENC-1147: a fully configured GitHub OAuth shape (the daemon's vault
// env carries the app private key) with no secret manager can mint
// connect URLs but never completes a callback; refuse to boot in that
// shape. Partial OAuth config cannot mint URLs and boots as before.
assertGitHubOAuthSecretManager({ ...cfg.github, privateKeyPem: process.env[GITHUB_APP_KEY_SECRET] }, secretManager);
const telemetry = new Telemetry({endpoint: cfg.telemetry.endpoint, username: cfg.telemetry.username, password: cfg.telemetry.password, serviceVersion: packageVersion});
if (telemetry.enabled) {
  telemetry.start(cfg.telemetry.exportIntervalMs);
  process.stderr.write(`[cac] telemetry: OTLP export to ${cfg.telemetry.endpoint} every ${cfg.telemetry.exportIntervalMs}ms\n`);
}
// ENC-811: the ledger gate wires only when URL, caller email, and the
// ledger service-account key all resolve. Partial config stays unwired;
// tenant spend then denies (fail closed) until ENC-1040 completes the
// production sign-in configuration.
const ledgerUrl = cfg.usageLedger.url;
const ledgerCallerEmail = cfg.usageLedger.callerEmail;
const ledgerCallerKey = cfg.usageLedger.callerPrivateKeyPem;
const ledgerTokenProvider =
  ledgerUrl && ledgerCallerEmail && ledgerCallerKey
    ? new ServiceAccountIdTokenProvider({
        clientEmail: ledgerCallerEmail,
        privateKeyPem: ledgerCallerKey,
        audience: ledgerUrl,
      })
    : undefined;
const usageLedgerGate =
  ledgerUrl && ledgerTokenProvider
    ? new UsageLedgerGate({
        client: new HttpUsageLedgerClient({
          url: ledgerUrl,
          timeoutMs: cfg.usageLedger.timeoutMs,
          tokenProvider: () => ledgerTokenProvider.getToken(),
        }),
        maxLivePerTenant: cfg.usageLedger.maxLivePerTenant,
        maxLifetimeMs: cfg.usageLedger.maxLifetimeMs,
        estimatedLifetimeMs: cfg.usageLedger.estimatedLifetimeMs,
      })
    : undefined;
process.stderr.write(`[cac] usage ledger: ${usageLedgerGate ? "configured" : "unconfigured"}\n`);
const daemon = new Daemon({
  telemetry,
  dataDir: cfg.dataDir,
  tenantId: cfg.tenantId,
  broker,
  localProviderEnabled,
  bootstrapTimeoutMs: cfg.bootstrapTimeoutMs,
  sprites: {
    token: cfg.providers.sprites.token,
    baseUrl: cfg.providers.sprites.apiUrl,
  },
  spriteCheckpointEnabled: cfg.providers.sprites.checkpointEnabled,
  spriteReaper: {
    intervalMs: cfg.providers.sprites.reaperIntervalMs,
    graceMs: cfg.providers.sprites.reaperGraceMs,
    enabled: cfg.providers.sprites.reaperEnabled,
    zombieStaleMs: cfg.providers.sprites.zombieStaleMs,
  },
  flyMachines: {
    token: cfg.providers.flyMachines.token,
    app: cfg.providers.flyMachines.app,
    region: cfg.providers.flyMachines.region,
    image: cfg.providers.flyMachines.image,
    baseUrl: cfg.providers.flyMachines.apiUrl,
  },
  wakeWebhook: cfg.wake.webhookUrl
    ? {
        url: cfg.wake.webhookUrl,
        secret: cfg.wake.webhookSecret,
        timeoutMs: cfg.wake.webhookTimeoutMs,
      }
    : undefined,
  github: {
    appId: cfg.github.appId,
    installationId: cfg.github.installationId,
    apiUrl: cfg.github.apiUrl,
    environmentRepos: cfg.github.environmentRepos,
    oauthClientId: cfg.github.oauthClientId,
    oauthClientSecret: cfg.github.oauthClientSecret,
    oauthStateSecret: cfg.github.oauthStateSecret,
    webhookSecret: cfg.github.webhookSecret,
    oauthCallbackOrigin: cfg.github.oauthCallbackOrigin,
  },
  entitlementGate,
  secretManager,
  secretManagerProjectId: cfg.gcp.secretManagerProjectId,
  rateCard: cfg.metering,
  usageLedgerGate,
  storage: cfg.storage,
});
daemon.start();
const sweep = await daemon.waitForBootSweep();
if (sweep.reapedVms > 0 || sweep.failedEnvs.length > 0) {
  process.stderr.write(
    `[cac] boot sweep: reaped ${sweep.reapedVms} orphaned verification VM(s), failed ${sweep.failedEnvs.length} interrupted publish(es)\n`,
  );
}
process.stderr.write(`[cac] broker: ${brokerLabel}\n`);

for (const p of daemon.providerStatus()) {
  process.stderr.write(
    `[cac] provider ${p.name}: ${p.available ? "available" : `unavailable (${p.reason})`}\n`,
  );
}
process.stderr.write(`[cac] data dir: ${cfg.dataDir}\n`);
process.stderr.write(`[cac] secret manager: ${secretManager ? "configured" : "unconfigured"}\n`);

const mcpServer = new McpServer(daemon);

let dashboard: RunningDashboard | null = null;
const dashboardPassword = cfg.http.dashboardPassword;
const dashboardPasswordHash = cfg.http.dashboardPasswordHash;
if (dashboardPassword || dashboardPasswordHash) {
  const { port, host, mcpPassword } = cfg.http;
  dashboard = await startDashboard(daemon, {
    token: dashboardPassword,
    passwordHash: dashboardPasswordHash,
    wakeToken: cfg.wake.token,
    port,
    host,
    // MCP HTTP accepts the legacy bearer and per-user tokens. Per-user
    // token resolution is DB-backed on the daemon store (wired in the
    // dashboard), so the surface stays enabled whenever the dashboard runs.
    mcp: {
      server: mcpServer,
      token: mcpPassword || undefined,
      assertionKeyring: assertionKeyringFromConfig(cfg.http),
      breakglassBearerRetired: cfg.http.breakglassBearerMode === "retire",
    },
    brokerLabel,
    version: packageVersion,
    firebaseVerifier,
    telemetry,
    googleOidc,
  });
  process.stderr.write(
    `[cac] dashboard: http://${host ?? "127.0.0.1"}:${dashboard.port}/ (${dashboardPasswordHash ? "login form (hashed password)" : "password auth"}, session & environment management)\n`,
  );
  // Gateway assertions ride on the legacy bearer (the service
  // credential), so the log advertises them only when both are
  // configured; a secret without the bearer leaves every asserted
  // call refused, and the warning below says so.
  process.stderr.write(
    `[cac] mcp http: http://${host ?? "127.0.0.1"}:${dashboard.port}/mcp (bearer auth: per-user tokens${mcpPassword ? " and legacy owner break-glass" : ""}${cfg.http.assertionSecret && mcpPassword ? ", gateway tenant assertions" : ""})\n`,
  );
  // Break-glass bearer mode (ENC-1044): logged at boot so the live
  // mode is visible in the daemon log. The default "allow" keeps the
  // direct bearer path; "retire" means the bearer transports gateway
  // assertions only.
  process.stderr.write(
    `[cac] mcp break-glass bearer mode: ${cfg.http.breakglassBearerMode}${cfg.http.breakglassBearerMode === "retire" ? " (gateway assertions only)" : " (direct bearer path live)"}\n`,
  );
  if (cfg.http.assertionSecret && !mcpPassword) {
    process.stderr.write(
      "[cac] mcp http warning: CAC_ASSERTION_SECRET is set without the legacy MCP bearer; gateway tenant assertions stay refused until the bearer is configured\n",
    );
  }
} else {
  process.stderr.write("[cac] dashboard: disabled (neither CAC_DASHBOARD_PASSWORD nor CAC_DASHBOARD_PASSWORD_HASH set)\n");
}

if (cfg.noStdio) {
  // Service mode (e.g. running as a Sprites service): no stdio client will
  // ever attach, and serveStdio() resolves the moment stdin hits EOF, which
  // would shut the daemon down immediately. Park forever instead; the
  // dashboard server and the wake pump keep the event loop busy, and the
  // process ends only when the service is stopped.
  process.stderr.write("[cac] stdio MCP: disabled (CAC_NO_STDIO=1, service mode)\n");
  await new Promise(() => {});
} else {
  await mcpServer.serveStdio();
}
if (dashboard) await dashboard.close();
await daemon.shutdown();
await telemetry.stop();
