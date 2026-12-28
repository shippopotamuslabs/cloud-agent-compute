// Shared artifact rig (CAC-96/CAC-99): a daemon plus dashboard
// with the gateway tenant-assertion keyring mounted, and the
// artifact HTTP helpers on top. Suites that drive sessions with
// no dashboard keep their own rig (test/artifact-capture.test.ts).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Broker } from "../../src/broker.js";
import { Daemon } from "../../src/daemon.js";
import type { SessionAgent } from "../../src/agent.js";
import { McpServer } from "../../src/mcp.js";
import { startDashboard, type RunningDashboard } from "../../src/dashboard.js";
import { CAC_ASSERTION_HEADER_NAME, type AssertionKeyring } from "../../src/tenant-assertion.js";
import { ARTIFACT_NOT_FOUND_BODY } from "../../src/dashboard-artifacts.js";
import { alwaysOpenLedgerGate } from "./usage-ledger.js";
import { makeEntitledGate } from "./dashboard-harness.js";
import { TEST_ASSERTION_SECRET, craftAssertion } from "./tenant-assertion.js";

export const TEST_DASH_PASSWORD = "test-dashboard-password";
export const TEST_MCP_CREDENTIAL = "test-mcp-credential";
export const TENANT_A = "tenant-a";
export const TENANT_B = "tenant-b";

const KEYRING: AssertionKeyring = {
  current: { kid: "k1", secret: TEST_ASSERTION_SECRET },
};

/** Wire text of the shared artifact 404 body. */
export const NOT_FOUND_TEXT = JSON.stringify(ARTIFACT_NOT_FOUND_BODY);

export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface ArtifactRig {
  dataDir: string;
  daemon: Daemon;
  dash: RunningDashboard;
  base: string;
  /** Close the dashboard and shut the daemon down. Never throws. */
  close: () => Promise<void>;
  /** Close, then remove the data directory. */
  cleanup: () => Promise<void>;
}

export interface ArtifactRigOpts {
  /** mkdtemp prefix when startRig creates the data dir. */
  dataDirPrefix?: string;
  /** Mount the assertion keyring. Defaults to true. */
  withKeyring?: boolean;
  /** Broker override, built from the data dir. */
  makeBroker?: (dataDir: string) => Broker;
  /** Disable the sprite reaper (restart rigs). */
  disableReaper?: boolean;
}

export async function startRigAt(dataDir: string, opts: ArtifactRigOpts = {}): Promise<ArtifactRig> {
  const daemon = new Daemon({
    dataDir,
    tenantId: "owner-tenant",
    entitlementGate: makeEntitledGate(),
    usageLedgerGate: alwaysOpenLedgerGate(),
    ...(opts.makeBroker ? { broker: opts.makeBroker(dataDir) } : {}),
    ...(opts.disableReaper ? { spriteReaper: { enabled: false } } : {}),
  });
  daemon.start();
  const dash = await startDashboard(daemon, {
    token: TEST_DASH_PASSWORD,
    port: 0,
    mcp: {
      server: new McpServer(daemon),
      token: TEST_MCP_CREDENTIAL,
      assertionKeyring: opts.withKeyring === false ? null : KEYRING,
    },
  });
  const close = async (): Promise<void> => {
    await dash.close().catch(() => undefined);
    await daemon.shutdown().catch(() => undefined);
  };
  return {
    dataDir,
    daemon,
    dash,
    base: `http://127.0.0.1:${dash.port}`,
    close,
    cleanup: async () => {
      await close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export async function startRig(opts: ArtifactRigOpts = {}): Promise<ArtifactRig> {
  const dataDir = mkdtempSync(join(tmpdir(), opts.dataDirPrefix ?? "cac-artifact-"));
  return startRigAt(dataDir, opts);
}

/** Service credential plus a fresh assertion for the tenant. */
export function gateway(tenant: string): Record<string, string> {
  return {
    authorization: `Bearer ${TEST_MCP_CREDENTIAL}`,
    [CAC_ASSERTION_HEADER_NAME]: craftAssertion({ sub: tenant }),
  };
}

export interface ArtifactMeta {
  artifact_id: string;
  filename: string;
  mime: string;
  size: number;
  sha256: string;
}

export interface ArtifactListBody {
  session_id: string;
  artifacts: ArtifactMeta[];
}

export interface ArtifactAckBody {
  ok: boolean;
  session_id: string;
  artifact_id: string;
  seq: number;
  type: string;
}

export interface ArtifactCallResult {
  status: number;
  text: string;
  bytes: Buffer;
  body: unknown;
  headers: Headers;
}

export async function callArtifact(
  rig: ArtifactRig,
  method: string,
  path: string,
  headers: Record<string, string>,
): Promise<ArtifactCallResult> {
  const res = await fetch(rig.base + path, { method, headers });
  const bytes = Buffer.from(await res.arrayBuffer());
  const text = bytes.toString("utf8");
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = null;
  }
  return { status: res.status, text, bytes, body, headers: res.headers };
}

export async function listArtifacts(rig: ArtifactRig, sid: string, tenant: string): Promise<ArtifactMeta[]> {
  const res = await callArtifact(rig, "GET", `/api/sessions/${sid}/artifacts`, gateway(tenant));
  assert.equal(res.status, 200, res.text);
  assert.equal((res.body as ArtifactListBody).session_id, sid);
  return (res.body as ArtifactListBody).artifacts;
}

export async function downloadArtifact(
  rig: ArtifactRig,
  sid: string,
  artifactId: string,
  tenant: string,
): Promise<ArtifactCallResult> {
  return callArtifact(rig, "GET", `/api/sessions/${sid}/artifacts/${artifactId}`, gateway(tenant));
}

export async function ackArtifact(
  rig: ArtifactRig,
  sid: string,
  artifactId: string,
  tenant: string,
): Promise<ArtifactCallResult> {
  return callArtifact(rig, "POST", `/api/sessions/${sid}/artifacts/${artifactId}/ack`, gateway(tenant));
}

/** Write exact bytes through the guest shell, base64 as the transport. */
export async function writeBytes(agent: SessionAgent, relPath: string, bytes: Buffer): Promise<void> {
  assert.equal(relPath.includes("'"), false, "test paths carry no shell quotes");
  await agent.exec(`printf '%s' '${bytes.toString("base64")}' | base64 -d > '${relPath}'`);
}

/** Events of one type on a session log, payloads only. */
export function eventsOfType(
  rig: ArtifactRig,
  tenant: string,
  sid: string,
  type: string,
): { payload: Record<string, unknown> }[] {
  return rig.daemon.store
    .getEvents(tenant, sid)
    .filter((e) => e.type === type)
    .map((e) => ({ payload: e.payload }));
}
