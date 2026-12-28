// Shared daemon + dashboard harness for suites that drive the real HTTP
// surface (ENC-803/804/805). Suites whose setup genuinely differs — a
// daemon with no dashboard, a non-owner daemon tenant, no entitlement
// gate — keep that part local and use only the pieces that match.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Daemon, type DaemonOptions, type SpendObserver } from "../../src/daemon.js";
import { McpServer } from "../../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../../src/dashboard.js";
import { hashPassword } from "../../src/password.js";
import { EntitlementGate, type EntitlementClient } from "../../src/entitlement.js";
import { ownerBreakglassPrincipal, type Principal } from "../../src/principal.js";
import type { RateCard } from "../../src/metering.js";
import { alwaysOpenLedgerGate } from "./usage-ledger.js";
import type { SecretManagerLike } from "../../src/secret-manager.js";
import type { AssertionKeyring } from "../../src/tenant-assertion.js";
import {
  TEST_OWNER_TENANT,
  TEST_PASSWORD,
  TEST_WAKE_TOKEN,
  makeTestVerifier,
  makeToken,
} from "./firebase-auth.js";

export interface TestDashboardHarness {
  daemon: Daemon;
  dataDir: string;
  dash: RunningDashboard;
  base: string;
  owner: Principal;
  asA: Record<string, string>;
  asB: Record<string, string>;
  asOwner: Record<string, string>;
  asWake: Record<string, string>;
}

export interface TestHarnessOptions {
  dataDirPrefix: string;
  /** Daemon tenant (the owner break-glass tenant). Defaults to TEST_OWNER_TENANT. */
  tenantId?: string;
  /** Entitlement gate for the daemon. Defaults to an always-entitled gate. */
  gate?: EntitlementGate;
  /** Daemon vault env map; defaults to process.env inside Daemon. */
  vaultEnv?: NodeJS.ProcessEnv;
  password?: string;
  wakeToken?: string;
  /** Legacy MCP bearer: when set, the dashboard mounts /mcp with this token. */
  mcpToken?: string;
  /** Gateway tenant assertion keyring (CAC-96 artifact routes, /mcp): passed to the mcp mount. */
  assertionKeyring?: AssertionKeyring | null;
  tenantA?: string;
  tenantB?: string;
  /** ENC-811 spend seam observer for the daemon under test. */
  spendObserver?: SpendObserver;
  /** ENC-807 tenant vault store for the daemon under test. */
  secretManager?: SecretManagerLike;
  /** ENC-1005 retained Secret Manager project id for the daemon under test. */
  secretManagerProjectId?: string;
  /** ENC-808 GitHub App minting config for the daemon under test. */
  github?: DaemonOptions["github"];
  /** ENC-810 rate card for the daemon under test. */
  rateCard?: RateCard;
  fetchJwks?: Parameters<typeof makeTestVerifier>[0];
}

export function makeEntitledGate(): EntitlementGate {
  return new EntitlementGate({
    client: { check: async () => "entitled" } satisfies EntitlementClient,
  });
}

export async function makeTestHarness(opts: TestHarnessOptions): Promise<TestDashboardHarness> {
  const password = opts.password ?? TEST_PASSWORD;
  const wakeToken = opts.wakeToken ?? TEST_WAKE_TOKEN;
  const tenantA = opts.tenantA ?? "tenant-a";
  const tenantB = opts.tenantB ?? "tenant-b";
  const dataDir = mkdtempSync(join(tmpdir(), opts.dataDirPrefix));
  const daemon = new Daemon({
    dataDir,
    tenantId: opts.tenantId ?? TEST_OWNER_TENANT,
    entitlementGate: opts.gate ?? makeEntitledGate(),
    usageLedgerGate: alwaysOpenLedgerGate(),
    ...(opts.vaultEnv ? { vaultEnv: opts.vaultEnv } : {}),
    ...(opts.spendObserver ? { spendObserver: opts.spendObserver } : {}),
    ...(opts.secretManager ? { secretManager: opts.secretManager } : {}),
    ...(opts.secretManagerProjectId ? { secretManagerProjectId: opts.secretManagerProjectId } : {}),
    ...(opts.github ? { github: opts.github } : {}),
    ...(opts.rateCard ? { rateCard: opts.rateCard } : {}),
  });
  daemon.start();
  const dash = await startDashboard(daemon, {
    passwordHash: await hashPassword(password),
    wakeToken,
    port: 0,
    firebaseVerifier: makeTestVerifier(opts.fetchJwks),
    ...(opts.mcpToken
      ? {
          mcp: {
            server: new McpServer(daemon),
            token: opts.mcpToken,
            ...(opts.assertionKeyring ? { assertionKeyring: opts.assertionKeyring } : {}),
          },
        }
      : {}),
  });
  return {
    daemon,
    dataDir,
    dash,
    base: `http://127.0.0.1:${dash.port}`,
    owner: ownerBreakglassPrincipal(daemon.tenantId),
    asA: { authorization: `Bearer ${makeToken(tenantA)}` },
    asB: { authorization: `Bearer ${makeToken(tenantB)}` },
    asOwner: { authorization: `Bearer ${password}` },
    asWake: { authorization: `Bearer ${wakeToken}` },
  };
}

export async function cleanupTestHarness(h: TestDashboardHarness): Promise<void> {
  await h.dash.close();
  await h.daemon.shutdown();
  rmSync(h.dataDir, { recursive: true, force: true });
}

/** Poll until `check` is true, or throw after `timeoutMs`. */
export async function waitFor(
  label: string,
  check: () => Promise<boolean> | boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}
