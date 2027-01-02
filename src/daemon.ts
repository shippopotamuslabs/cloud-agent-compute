// Daemon: the control plane. Owns the session registry, the event store,
// the broker consumer pump, the providers, and the live session agents.
// The MCP layer (mcp.ts) is a thin protocol shell over this class.

import { randomUUID } from "node:crypto";
import { statfsSync } from "node:fs";
import { join } from "node:path";
import { SessionAgent } from "./agent.js";
import { Telemetry } from "./telemetry.js";
import { LocalBroker, type Broker, type DlqEntry } from "./broker.js";
import {
  captureSessionCheckpoint,
  isCheckpointExpired,
  SessionCheckpointError,
  type SessionCheckpointRecord,
} from "./session-checkpoints.js";
import { Outbox } from "./outbox.js";
import { SESSION_OUTBOX_DIR, buildSessionOutboxGuidance } from "./artifact-outbox.js";
import {
  ackedArtifactIds,
  assembleCapturedArtifacts,
  captureSessionArtifacts,
  type AssembledArtifact,
} from "./artifact-capture.js";
import { EventPump } from "./pump.js";
import { makeBootstrapFile, PUBLISH_STRATEGY, runBootstrapScript } from "./env-bootstrap.js";
import { assertScriptHasNoSecrets, redactSecrets, validateSetupScriptSize } from "./script-safety.js";
import {
  EventStore,
  isValidTenantEventBudgetBytes,
  sha256Hex,
  type StorageBudgetOptions,
  type StorageStats,
} from "./store.js";
import { isFinishedStatus } from "./dashboard-format.js";
import { WakeEngine, type WakeWebhookOptions } from "./wake.js";
import {
  DEFAULT_TENANT,
  type AdminTenantTotals,
  type AdminUsageSummary,
  type BootstrapStageTiming,
  type EnvironmentCheckpointError,
  type EnvironmentState,
  type EventType,
  type RestoreFallbackInfo,
  type SessionArtifactInfo,
  type SessionEvent,
  type SessionKind,
  type SessionState,
  type SessionStatus,
  type UsageWindowBasis,
  type WakeRecord,
} from "./types.js";
import {
  GITHUB_APP_KEY_SECRET,
  GitHubAppMinter,
  VAULT_BOOTSTRAP_TTL_MS,
  VAULT_CIPHERTEXT_TENANT_ONLY,
  VAULT_UNLOCK_TENANT_ONLY,
  VaultAuthError,
  VaultValidationError,
  assertTenantAccountForVault,
  decryptTenantSecret,
  hashVaultToken,
  isRepositorySlug,
  isVaultSecretName,
  listVaultSecretNames,
  newVaultToken,
  vaultBootstrapPath,
  type VaultPullResult,
} from "./vault.js";
import {
  getGitHubInstallationFor as getGitHubInstallationForTenant,
  registerGitHubInstallation as registerGitHubInstallationForTenant,
  unregisterGitHubInstallation as unregisterGitHubInstallationForTenant,
  type GitHubInstallationOptions,
  type GitHubInstallationSummary,
} from "./github-installations.js";
import {
  createGitHubConnectUrl,
  getFreshGitHubAccessToken, encryptGitHubOAuthTokens,
  githubConnectUrlIfRequired,
  handleGitHubOAuthCallback,
  GITHUB_OAUTH_TOKENS_SECRET,
  type GitHubOAuthOptions,
} from "./github-oauth.js";
import { handleGitHubWebhook, type GitHubWebhookStatus } from "./github-webhook.js";
import { isLabelSafeAlias, type SecretManagerLike, type TenantCiphertext } from "./secret-manager.js";
import { shq, type ExecChannel } from "./channel.js";
import {
  RepoBindingValidationError,
  captureBaselineHead,
  captureHeadBranchState,
  captureSessionDiff as captureGitDiff,
  checkoutBoundRepositoryBranch,
  cloneBoundRepository,
  isValidHeadBranch,
  normalizeRepoSlug,
} from "./repo-binding.js";
import {
  SessionWorkingDiffError,
  WorkingDiffCaptureError,
  captureWorkingDiff,
  type SessionWorkingDiff,
} from "./working-diff.js";
import {
  EnvironmentBranchError,
  GITHUB_BRANCH_READ_PERMISSIONS,
  GITHUB_PR_DETAIL_PERMISSIONS,
  GITHUB_PR_MERGE_FALLBACK_PERMISSIONS,
  GITHUB_PR_MERGE_PERMISSIONS,
  GITHUB_PR_READ_PERMISSIONS,
  SessionPullRequestError,
  fetchSessionPullRequestDetail,
  listPullRequestsForHead,
  listRepositoryBranches,
  mergeSessionPullRequest,
  type EnvironmentBranchList,
  type PullRequestMergeMethod,
  type SessionPullRequestDetail,
  type SessionPullRequestList,
  type SessionPullRequestMergeResult,
} from "./github-prs.js";

/** How long an unlocked tenant vault key stays in daemon memory (ENC-807). */
export const VAULT_DEK_TTL_MS = 15 * 60 * 1000;
/** Per-tenant vault-name catalog cache TTL (ENC-807). */
export const VAULT_CATALOG_TTL_MS = 60_000;
/** Largest tenant ciphertext the daemon accepts (matches the request-body budget). */
export const MAX_TENANT_CIPHERTEXT_BYTES = 16_384;

export type { GitHubInstallationSummary } from "./github-installations.js";
import {
  createMcpToken as mintMcpTokenForTenant,
  listMcpTokens as listMcpTokensForTenant,
  resolveMcpTokenPrincipal as resolveMcpTokenPrincipalFromStore,
  revokeMcpToken as revokeMcpTokenForTenant,
  type MintedMcpToken,
} from "./mcp-tokens.js";
import type { McpTokenSummary } from "./store.js";
import { EntitlementGate, type EntitlementStatus } from "./entitlement.js";
import {
  buildMeteringRecord,
  settlementActiveMs,
  summarizeMeteringRecords,
  DEFAULT_RATE_CARD,
  defaultUsagePeriod,
  type MeteringSource,
  type PublishAttribution,
  type RateCard,
  type TenantUsage,
} from "./metering.js";
import { SpendLedger, UsageLedgerError, UsageLedgerGate } from "./usage-ledger.js";
import {
  isDashboardOperator,
  isOwnerBreakglass,
  isTenantAccount,
  isTenantPrincipal,
  tenantPrincipal,
  type Principal,
} from "./principal.js";
import {
  CURATED_ENVIRONMENTS,
  curatedDescription,
  isCuratedEnvironmentSlug,
  projectCuratedEnvironment,
  type PublishedEnvironmentSnapshot,
} from "./curated-envs.js";
import type { BootstrapFile, CheckpointSource, ComputeProvider, ProviderSession, ProviderVmRef, SessionSpec } from "./providers/index.js";
import { LocalProvider } from "./providers/local.js";
import { parseSessionSpriteName, SpritesProvider, type SpritesOptions } from "./providers/sprites.js";
import { isProviderFatalError } from "./providers/index.js";
import { FlyMachinesProvider, type FlyMachinesOptions } from "./providers/fly-machines.js";
import {
  SpriteReconciler,
  buildSessionRefMap,
  reapListedVms,
  sweepOrphanedCheckpointSources as sweepCheckpointSources,
  type RecentReap,
  type RecentZombieReap,
  type DeadSessionSettledObserver,
  type ExpiredCheckpointEntry,
  type IdleSweepCandidate,
  type ReconcileResult,
  type SpriteReconcilerProvider,
} from "./sprite-reconciler.js";

export type { DeadSessionSettlement, DeadSessionSettledObserver } from "./sprite-reconciler.js";

/** Sprites provider name; the single literal passed to the reconciler/deps (ENC-809). */
const SPRITES_PROVIDER_NAME = "sprites";

/** Fly Sprites free plan cap; move to config when plans vary. */
export const SPRITES_FREE_PLAN_LIMIT = 3;

/** Sprite-quota snapshot cache TTL; see listSpriteQuota. */
export const SPRITE_QUOTA_CACHE_TTL_MS = 30_000;

export interface SpriteQuotaHolder {
  name: string;
  session_id: string | null;
  kind: "session" | "checkpoint";
}

export interface SpriteQuota {
  limit: number;
  in_use: number;
  checkpoint_in_use: number;
  holders: SpriteQuotaHolder[];
}

/** Published Management API version carried on /api/account (ENC-805). */
export const MANAGEMENT_API_VERSION = 1;

export interface DaemonOptions {
  dataDir: string;
  tenantId?: string;
  /** Broker override (step 4: Cloudflare Queues). Defaults to the local SQLite broker. */
  broker?: Broker;
  /** Sprites provider options (e.g. loaded from cac.json). */
  sprites?: SpritesOptions;
  /** Fly Machines provider options (e.g. loaded from cac.json). */
  flyMachines?: FlyMachinesOptions;
  /**
   * Whether the local provider may create sessions. A local session is a
   * shell on the daemon host itself, so this must be off wherever the
   * daemon is network-exposed; the entrypoint enables it only outside
   * service mode (or on explicit opt-in). Defaults to true for direct
   * library/test use.
   */
  localProviderEnabled?: boolean;
  /** Optional wake webhook target (fire-and-forget POST on new wake records). */
  wakeWebhook?: WakeWebhookOptions;
  /** Optional override for clean-room bootstrap script timeout (ms). */
  bootstrapTimeoutMs?: number;
  /** Optional override for clean-room bootstrap poll interval (ms). */
  bootstrapPollIntervalMs?: number;
  /**
   * Environment map the vault reads secret values from (defaults to
   * process.env). Fly injects the daemon's secrets here in production;
   * tests inject a fake map. Values are read at pull time only.
   */
  vaultEnv?: NodeJS.ProcessEnv;
  /**
   * GitHub App minting configuration (identifiers only). The app private
   * key is a vault secret (CAC_VAULT_GITHUB_APP_KEY) read from vaultEnv
   * at mint time; it is never part of this options object.
   */
  github?: {
    appId?: string;
    installationId?: string;
    apiUrl?: string;
    /** Repository slug ("owner/repo") bound to an environment or project name. */
    environmentRepos?: Record<string, string>;
    /** Fetch override for tests. */
    fetchFn?: typeof fetch;
    /** GitHub App OAuth connect flow (ENC-1023); secrets stay Fly-side, never logged. */
    oauthClientId?: string;
    oauthClientSecret?: string;
    oauthStateSecret?: string;
    /** GitHub App webhook HMAC secret (ENC-1023 P2-B); secret, never logged. */
    webhookSecret?: string;
    oauthTokenUrl?: string;
    /**
     * Repository clone runner override for tests (ENC-1013): receives
     * the session channel, bound slug, and minted token; the default
     * runs git clone + remote scrub through the channel. Production
     * wiring never sets this.
     */
    cloneFn?: (args: { channel: ExecChannel; repository: string; token: string; branch?: string }) => Promise<void>;
  };
  /**
   * Tenant spend gate checked at session.create. When absent, a default
   * gate applies: tenant principals deny (fail closed) and owner
   * break-glass principals pass, so direct library and stdio callers keep
   * today's behavior while tenants stay closed until an entitlement
   * client is configured.
   */
  entitlementGate?: EntitlementGate;
  /**
   * ENC-811 seam: notified immediately before provider spend at setup VM
   * create, publish-verify VM create, and session create. Reservation
   * itself lives in withLedgerReservation. A throwing observer never
   * changes behavior.
   */
  spendObserver?: SpendObserver;
  /**
   * Usage metering rate card (ENC-810). Absent means the explicit
   * zero-price default: records accumulate real lifetimes at cost 0,
   * each citing the card version that priced it.
   */
  rateCard?: RateCard;
  /**
   * ENC-811: shared-pool ledger gate. When set, session create, setup
   * create, and publish verification reserve before provider spend and
   * deny on any ledger failure (fail closed). When absent, tenant and
   * dashboard-operator spend deny (fail closed); owner break-glass
   * still proceeds because that path funds compute personally.
   */
  usageLedgerGate?: UsageLedgerGate;
  /**
   * ENC-811 seam: notified once per sprite successfully reaped by the
   * orphan reconciler (shape only here; no billing or settlement events).
   * Fired only on a successful reap — never on failure or already-gone.
   * A throwing observer never blocks a reap (see SpriteReconciler.notifySettled).
   */
  onDeadSessionSettled?: DeadSessionSettledObserver;
  /**
   * Sprite orphan reconciler tuning (ENC-809). Defaults: interval 60s,
   * grace 10min, enabled when the Sprites provider is available. `now`
   * is an injectable clock for tests; first-seen grace is daemon-observed
   * in memory, so a fresh boot reaps nothing until grace after first
   * observation. Tests may pass grace/interval 0 (config floors at the
   * config layer via parseTimeoutMs).
   */
  spriteReaper?: {
    intervalMs?: number;
    graceMs?: number;
    enabled?: boolean;
    now?: () => number;
    /** Zombie staleness threshold (ENC-999); defaults to 24h. */
    zombieStaleMs?: number;
    /** Idle threshold before live sessions are checkpoint-stopped (CAC-119); defaults to 7d. */
    idleStopMs?: number;
  };
  /** Sprite checkpoint creation on publish (ENC-1080); defaults to true. */
  spriteCheckpointEnabled?: boolean;
  /**
   * GCP Secret Manager client for per-tenant vault ciphertext (ENC-807).
   * Absent means unconfigured: tenant vault surfaces answer as before
   * (empty catalog, bind/pull report the store as not configured).
   * The operator vaultEnv path never depends on this.
   */
  secretManager?: SecretManagerLike;
  /**
   * GCP project id for the Secret Manager client (ENC-1005 admin status).
   * Identifier only, retained for the read-only vault status surface;
   * the client itself never exposes it.
   */
  secretManagerProjectId?: string;
  /** Vault DEK memory TTL override in ms (tests). Defaults to VAULT_DEK_TTL_MS. */
  vaultDekTtlMs?: number;
  /**
   * Event-log growth budgets (ENC-812), passed to the event store.
   * Absent means unlimited: the mechanism ships off until the operator
   * sets a per-tenant budget from the /api/system storage numbers.
   */
  storage?: StorageBudgetOptions;
  telemetry?: Telemetry;
}

/** One impending provider spend (ENC-811 seam; see DaemonOptions.spendObserver). */
export interface SpendObserverEvent {
  kind: "setup" | "verify" | "session";
  tenantId: string;
  environment: string;
  provider: string;
}

export type SpendObserver = (event: SpendObserverEvent) => void | Promise<void>;

interface LiveSession {
    tenantId: string;
  agent: SessionAgent;
  provider: ComputeProvider;
  providerSession: ProviderSession;
  kind: SessionKind;
  /** For setup sessions: the environment being built. For run sessions: the environment in use. */
  environment: string;
  provisioning?: boolean;
  /** Set while checkpointStopSession owns teardown; new invocations refuse to start. */
  stopping?: boolean;
  abortProvisioning?: AbortController;
  provisioningPromise?: Promise<void>;
  /** Tenant and operator sessions must keep a live ledger hold. */
  ledgerRequired?: boolean;
  holdHeartbeat?: NodeJS.Timeout;
}

interface ActivePublish {
    tenantId: string;
  environment: string;
  setupSessionId: string;
  verifySessionId: string;
  verifyProviderRef?: string;
  abortController: AbortController;
  promise?: Promise<void>;
}

/** Environment names become path segments in checkpoint ids; keep them tame. */
export function validateEnvironmentName(name: unknown): string {
  if (typeof name !== "string" || name.length === 0) throw new Error("environment name is required");
  if (name === "default") throw new Error(`environment name "default" is reserved (it is the implicit, always-published environment)`);
  if (name.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..")) {
    throw new Error(`invalid environment name: ${name} (letters, digits, '.', '_', '-', max 64 chars)`);
  }
  return name;
}

export class EnvDecisionConflictError extends Error {}
export class EnvDecisionValidationError extends Error {}
export class SessionManagementConflictError extends Error {}

/**
 * Internal sentinel (CAC-96 fix round): a serialized session emit
 * whose guard refused at emit time. The ack path catches it and
 * answers not-found; it never reaches a caller as a failure.
 */
class SessionEmitGuardRefusedError extends Error {
  constructor() {
    super("session emit refused by its guard");
  }
}

/**
 * ENC-999 zombie threshold default (shared definition: non-terminal
 * status, no live handle, last activity older than this). The periodic
 * reconciler sweep and reapSessionFromDashboard both use the resolved
 * zombieStaleMs field, which defaults to this value; the mirror
 * constant in dashboard-format.ts backs the UI predicate unchanged.
 */
const ZOMBIE_STALE_MS = 24 * 60 * 60 * 1000;
/** Idle threshold before the reconciler checkpoint-stops a live session (CAC-119): 7 days. */
export const SESSION_IDLE_SWEEP_MS = 7 * 86_400_000;
export class EnvManagementConflictError extends Error {}
export class EnvManagementValidationError extends Error {}

/**
 * Shared installation-token minting preamble failure (ENC-808/ENC-1013):
 * minting is unconfigured, or no installation is registered for the
 * tenant. Internal to the daemon: callers map `kind` to their own failure
 * policy (vault-pull unavailable reasons vs plain validation errors).
 */
class GitHubMintingUnavailableError extends Error {
  readonly kind: "unconfigured" | "no-installation";
  constructor(kind: "unconfigured" | "no-installation", message: string) {
    super(message);
    this.kind = kind;
  }
}

/**
 * Tenant-partitioned map: an entry is addressed by (tenantId, id), so no
 * composite string key is ever built and one tenant's entries can be
 * iterated without scanning other tenants'. Deleting a tenant's last
 * entry drops its inner map, so empty partitions never accumulate.
 */
class TenantScopedMap<V> {
  private byTenant = new Map<string, Map<string, V>>();

  get(tenantId: string, id: string): V | undefined {
    return this.byTenant.get(tenantId)?.get(id);
  }

  set(tenantId: string, id: string, value: V): this {
    let inner = this.byTenant.get(tenantId);
    if (!inner) {
      inner = new Map<string, V>();
      this.byTenant.set(tenantId, inner);
    }
    inner.set(id, value);
    return this;
  }

  delete(tenantId: string, id: string): boolean {
    const inner = this.byTenant.get(tenantId);
    if (!inner) return false;
    const deleted = inner.delete(id);
    if (inner.size === 0) this.byTenant.delete(tenantId);
    return deleted;
  }

  has(tenantId: string, id: string): boolean {
    return this.byTenant.get(tenantId)?.has(id) ?? false;
  }

  /** Iterate one tenant's `[id, value]` entries only. */
  *entriesForTenant(tenantId: string): IterableIterator<[string, V]> {
    const inner = this.byTenant.get(tenantId);
    if (inner) yield* inner.entries();
  }

  /** Iterate every value across all tenants (shutdown / boot sweeps). */
  *values(): IterableIterator<V> {
    for (const inner of this.byTenant.values()) yield* inner.values();
  }
}

/** A folded environment carrying a published snapshot (published fields narrowed non-null). */
type PublishedEnvironmentState = PublishedEnvironmentSnapshot;

/** Trigger recorded on every session checkpoint-stop call (CAC-117). */
export type SessionStopTrigger = "manual" | "dashboard" | "idle_sweep" | "ledger";

export type SessionCheckpointStopErrorCode =
  | "session_busy"
  | "checkpoint_capture_failed"
  | "checkpoint_verification_failed"
  | "provider_unsupported";

/** Structured error thrown by `Daemon.checkpointStopSession` without tearing down the VM. */
export class SessionCheckpointStopError extends Error {
  readonly code: SessionCheckpointStopErrorCode;
  readonly sessionId: string;

  constructor(
    code: SessionCheckpointStopErrorCode,
    sessionId: string,
    message: string,
    opts?: ErrorOptions,
  ) {
    super(message, opts);
    this.name = "SessionCheckpointStopError";
    this.code = code;
    this.sessionId = sessionId;
  }
}

export type SessionCheckpointCreateErrorCode =
  | "checkpoint_expired"
  | "checkpoint_restore_failed"
  | "invalid_branch";

/** Structured error thrown by `Daemon.createSession` for explicit checkpoint or branch failures. */
export class SessionCheckpointCreateError extends Error {
  readonly code: SessionCheckpointCreateErrorCode;
  readonly checkpointId?: string;
  readonly expiresAt?: string;

  constructor(
    code: SessionCheckpointCreateErrorCode,
    message: string,
    opts?: { checkpointId?: string; expiresAt?: string; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "SessionCheckpointCreateError";
    this.code = code;
    this.checkpointId = opts?.checkpointId;
    this.expiresAt = opts?.expiresAt;
  }
}

export interface SessionCheckpointSummary {
  checkpoint_id: string;
  session_id: string;
  environment: string | null;
  repo: string | null;
  branch: string | null;
  head_commit: string | null;
  title: string | null;
  taken_at: string;
  last_activity_at: string | null;
  expires_at: string;
  dirty_at_capture: boolean;
}

export interface CheckpointStopResult {
  stopped: boolean;
  deferred?: boolean;
  was_live: boolean;
  status: SessionStatus;
  checkpoint_id: string | null;
  expires_at: string | null;
}

function providerClaimsCheckpointSupport(provider: ComputeProvider): boolean {
  return (
    typeof provider.createCheckpoint === "function" &&
    typeof provider.listCheckpoints === "function"
  );
}

/** Publish-time checkpoint capture state (CAC-111): capture, kill-switch off, or provider without support. */
type PublishCheckpointCapture = "active" | "disabled" | "unsupported";

/** A published checkpoint (ENC-1080) whose fields agree with the published script. */
interface PublishedCheckpoint {
  ref: string;
  source_ref: string;
  sha256: string;
  revision: number;
}

/** A validated published snapshot ready for clean-room script replay. */
interface PublishedReplay {
  script: string;
  sha256: string;
  revision: number;
  provider: string;
  /** Published checkpoint (ENC-1080); null for legacy snapshots and repo-bound curated snapshots. */
  checkpoint: PublishedCheckpoint | null;
}

/**
 * Build the single checkpoint value for a folded state, or null when
 * any field is missing or disagrees with the published script/revision
 * (invalid combinations are unrepresentable past this point).
 */
export function publishedCheckpointFor(envState: Pick<
  EnvironmentState,
  | "published_script"
  | "published_script_sha256"
  | "published_script_revision"
  | "published_checkpoint_ref"
  | "published_checkpoint_source_ref"
  | "published_checkpoint_sha256"
  | "published_checkpoint_revision"
>): PublishedCheckpoint | null {
  const ref = envState.published_checkpoint_ref;
  const source_ref = envState.published_checkpoint_source_ref;
  const sha256 = envState.published_checkpoint_sha256;
  const revision = envState.published_checkpoint_revision;
  if (
    typeof ref !== "string" || ref.length === 0 ||
    typeof source_ref !== "string" || source_ref.length === 0 ||
    sha256 === null || revision === null ||
    sha256 !== envState.published_script_sha256 ||
    revision !== envState.published_script_revision ||
    envState.published_script === null ||
    sha256Hex(envState.published_script) !== sha256
  ) {
    return null;
  }
  return { ref, source_ref, sha256, revision };
}

/**
 * Whether a folded state carries a published snapshot at all: version
 * >= 1 with every published field present. Shared by the throwing
 * replay validation (which layers its not-published / archived error
 * distinction on top) and the curated fallback's null-return path.
 */
function hasPublishedSnapshot(envState: EnvironmentState | null): envState is PublishedEnvironmentState {
  return (
    envState !== null &&
    envState.version >= 1 &&
    envState.published_script !== null &&
    envState.published_script_sha256 !== null &&
    envState.published_script_revision !== null
  );
}

/** hasPublishedSnapshot plus not archived: a runnable published snapshot. */
function hasRunnablePublishedSnapshot(envState: EnvironmentState | null): envState is PublishedEnvironmentState {
  return hasPublishedSnapshot(envState) && !envState.archived;
}

export class Daemon {
  readonly store: EventStore;
  readonly broker: Broker;
  readonly pump: EventPump;
  /**
   * Owner (break-glass) tenant from config. Construction-time identity
   * only: it seeds break-glass principals at transport boundaries and the
   * boot sweep. Everyday operations take their tenant from the acting
   * Principal, never from this field.
   */
  readonly tenantId: string;
  private readonly dataDir: string;
  readonly startedAt = new Date().toISOString();
  private providers = new Map<string, ComputeProvider>();
  private live = new TenantScopedMap<LiveSession>();
  private publishingEnvs = new TenantScopedMap<ActivePublish>();
  private wakeByTenant = new Map<string, WakeEngine>();
  private wakeWebhookOpts?: WakeWebhookOptions;
  private sessionEventChains = new TenantScopedMap<Promise<void>>();
  private bootSweepPromise: Promise<{ reapedVms: number; failedEnvs: string[] }> | null = null;
  private bootstrapTimeoutMs?: number;
  private bootstrapPollIntervalMs?: number;
  private vaultEnv: NodeJS.ProcessEnv;
  private githubOpts: NonNullable<DaemonOptions["github"]>;
  private readonly entitlementGate: EntitlementGate;
  private readonly spendObserver?: SpendObserver;
  private readonly rateCard: RateCard;
  private readonly spendLedger: SpendLedger;
  private readonly onDeadSessionSettled?: DeadSessionSettledObserver;
  private readonly spriteReaperIntervalMs: number;
  private readonly zombieStaleMs: number;
  private readonly idleStopMs: number;
  private readonly clockNow: () => number;
  private readonly spriteCheckpointEnabled: boolean;
  private spriteReaperTimer: NodeJS.Timeout | null = null;
  private usageLedgerSweepTimer: NodeJS.Timeout | null = null;
  /** Lifetime-cap keys whose VM stop has not yet succeeded. */
  private readonly pendingLedgerStops = new Map<string, string>();
  /** Last sprite-quota snapshot and its expiry; see listSpriteQuota. */
  private spriteQuotaCache: { value: SpriteQuota; expiresAt: number } | null = null;
  private spriteQuotaInflight: Promise<SpriteQuota> | null = null;
  /** In-flight zombie reaps by tenant+session key: overlapping sweep and
   * dashboard reaps join the same promise (one capture, one destroy, one
   * terminal event). Entries clear on settle. */
  private readonly zombieReapInflight = new Map<string, Promise<{ destroyedRef: string | null; ageMs: number } | null>>();
  private readonly checkpointStopInflight = new Map<string, Promise<CheckpointStopResult>>();
  /** In-flight settle diff captures by tenant+session key (same join rule). */
  private readonly diffCaptureInflight = new Map<string, Promise<void>>();
  /** In-flight settle artifact sweeps by tenant+session key (same join rule). */
  private readonly artifactCaptureInflight = new Map<string, Promise<boolean>>();
  /** Coalesced observed-branch probes by tenant+session key (CAC-107):
   * at most one probe runs per session; execs that finish during a
   * probe set dirty and get exactly one follow-up probe. Entries
   * clear when idle. */
  private readonly branchProbeState = new Map<string, { running: boolean; dirty: boolean }>();
  private readonly spriteReconciler: SpriteReconciler;
  /** Delivered bootstrap-file path per session (shred target at exchange). */
  private vaultDeliveredPaths = new TenantScopedMap<string>();
  private readonly secretManager?: SecretManagerLike;
  private readonly secretManagerProjectId: string | null;
  private readonly vaultDekTtlMs: number;
  readonly telemetry: Telemetry;
  /** Unlocked tenant DEKs in memory only, zeroized on expiry or replacement (ENC-807). */
  private vaultDeks = new Map<string, { dek: Buffer; expiresAt: number }>();
  private vaultCatalogCache = new Map<string, { names: string[]; expiresAt: number }>();
  private vaultCatalogInflight = new Map<string, Promise<string[]>>();

  constructor(opts: DaemonOptions) {
    this.tenantId = opts.tenantId ?? DEFAULT_TENANT;
    this.bootstrapTimeoutMs = opts.bootstrapTimeoutMs;
    this.bootstrapPollIntervalMs = opts.bootstrapPollIntervalMs;
    this.vaultEnv = opts.vaultEnv ?? process.env;
    this.githubOpts = opts.github ?? {};
    this.entitlementGate = opts.entitlementGate ?? new EntitlementGate({});
    this.spendObserver = opts.spendObserver;
    this.rateCard = opts.rateCard ?? DEFAULT_RATE_CARD;
    this.telemetry = opts.telemetry ?? new Telemetry({serviceVersion: "0.0.0"});
    this.spendLedger = new SpendLedger(opts.usageLedgerGate);
    this.onDeadSessionSettled = opts.onDeadSessionSettled;
    this.spriteReaperIntervalMs = opts.spriteReaper?.intervalMs ?? 60_000;
    this.zombieStaleMs =
      typeof opts.spriteReaper?.zombieStaleMs === "number" &&
      Number.isFinite(opts.spriteReaper.zombieStaleMs) &&
      opts.spriteReaper.zombieStaleMs > 0
        ? opts.spriteReaper.zombieStaleMs
        : ZOMBIE_STALE_MS;
    this.idleStopMs =
      typeof opts.spriteReaper?.idleStopMs === "number" &&
      Number.isFinite(opts.spriteReaper.idleStopMs) &&
      opts.spriteReaper.idleStopMs > 0
        ? opts.spriteReaper.idleStopMs
        : SESSION_IDLE_SWEEP_MS;
    this.clockNow = opts.spriteReaper?.now ?? (() => Date.now());
    this.spriteCheckpointEnabled = opts.spriteCheckpointEnabled ?? true;
    this.secretManager = opts.secretManager;
    this.secretManagerProjectId = opts.secretManagerProjectId ?? null;
    this.vaultDekTtlMs = opts.vaultDekTtlMs ?? VAULT_DEK_TTL_MS;
    this.dataDir = opts.dataDir;
    this.store = new EventStore(join(opts.dataDir, "events.db"), opts.storage ?? {});
    this.broker = opts.broker ?? new LocalBroker(join(opts.dataDir, "broker.db"));
    this.pump = new EventPump(this.broker, this.store);
    // Phase 4: the wake engine backfills from the persisted log and then
    // follows newly persisted events, writing durable wake records.
    this.wakeWebhookOpts = opts.wakeWebhook;
    // Wake engines are tenant-bound, one per tenant, created lazily the
    // first time the tenant appends an event. The owner tenant engine is
    // built here at boot (break-glass construction site); the dispatch
    // subscription creates engines for any other tenant on first append.
    this.wakeForTenant(this.tenantId);
    this.store.onAppend((ev) => {
      this.wakeForTenant(ev.tenant_id);
    });
    const local = new LocalProvider(
      join(opts.dataDir, "workspaces"),
      opts.localProviderEnabled ?? true,
    );
    this.providers.set(local.name, local);
    const sprites = new SpritesProvider({
      ...opts.sprites,
      onApiResult: opts.sprites?.onApiResult ?? ((info) => {
        this.telemetry.counter("cac_provider_requests_total", {provider:"sprites", outcome: info.outcome, status: String(info.status ?? "none")});
      }),
    });
    this.providers.set(sprites.name, sprites);
    const flyMachines = new FlyMachinesProvider(opts.flyMachines);
    this.providers.set(flyMachines.name, flyMachines);
    this.spriteReconciler = new SpriteReconciler({
      store: this.store,
      provider: () => this.spriteReaperProvider(),
      providerName: SPRITES_PROVIDER_NAME,
      ownerTenantId: this.tenantId,
      liveRefs: () => this.spriteLiveRefs(),
      liveTenants: () => {
        const tenantIds: string[] = [];
        for (const live of this.live.values()) tenantIds.push(live.tenantId);
        return tenantIds;
      },
      now: this.clockNow,
      graceMs: opts.spriteReaper?.graceMs ?? 600_000,
      enabled: opts.spriteReaper?.enabled ?? true,
      onSettled: this.onDeadSessionSettled,
      listZombieCandidates: (nowMs) => this.listZombieCandidates(nowMs),
      reapZombie: (tenantId, sessionId, nowMs) => this.reapZombieSessionCore(tenantId, sessionId, nowMs),
      listIdleCandidates: (nowMs) => this.listIdleSweepCandidates(nowMs),
      checkpointStopIdle: (tenantId, sessionId) =>
        this.checkpointStopSession(sessionId, "idle_sweep", tenantPrincipal(tenantId)),
      listExpiredCheckpoints: (nowMs) =>
        this.store.sessionCheckpoints.listExpired(nowMs).map((rec) => ({
          tenantId: rec.tenant_id,
          checkpointId: rec.checkpoint_id,
          sourceRef: rec.source_ref,
        })),
      expireCheckpoint: (entry, nowMs) => this.expireSessionCheckpoint(entry, nowMs),
      // CAC-95: sweep a registered session's outbox through a
      // rebuilt channel before the reconciler destroys its VM.
      // Artifacts-only here: no settle diff is taken at this site.
      // An incomplete sweep throws so the reconciler retries.
      captureArtifacts: async (tenantId, sessionId, providerRef) => {
        const rec = this.store.getSessionRecord(tenantId, sessionId);
        const channel = this.channelForSession(
          tenantId,
          sessionId,
          rec ?? { provider: SPRITES_PROVIDER_NAME, provider_ref: providerRef, workdir: null },
        );
        // Honor the reconciler retry contract: a missing channel
        // throws like an incomplete sweep, so the reconciler keeps
        // the sprite for the next tick instead of destroying
        // custody with it. The reconciler logs the failure.
        if (!channel) throw new Error("artifact sweep channel unavailable");
        if (!(await this.captureSessionArtifactsNow(tenantId, sessionId, channel))) {
          throw new Error("artifact sweep incomplete");
        }
      },
    });
  }

  private wakeForTenant(tenantId: string): WakeEngine {
    let engine = this.wakeByTenant.get(tenantId);
    if (!engine) {
      engine = new WakeEngine(this.store, tenantId, this.wakeWebhookOpts);
      this.wakeByTenant.set(tenantId, engine);
      engine.start();
    }
    return engine;
  }

  start(): void {
    this.pump.start();
    if (!this.bootSweepPromise) {
      this.bootSweepPromise = this.sweepOrphanedPublishes().catch(() => ({ reapedVms: 0, failedEnvs: [] }));
    }
    if (
      !this.spriteReaperTimer &&
      (this.spriteReconciler.armedProvider() || this.spriteReconciler.zombieEnabled) &&
      this.spriteReaperIntervalMs > 0
    ) {
      this.spriteReaperTimer = setInterval(() => {
        void this.reconcileSpritesOnce().catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[cac] sprite reconciler: tick failed: ${msg}\n`);
        });
      }, this.spriteReaperIntervalMs);
      this.spriteReaperTimer.unref();
      // ENC-999: one immediate boot tick so handle-loss zombies sweep at
      // boot instead of waiting a full interval. Sprite grace still
      // protects sprites (firstSeen starts empty at boot).
      void this.reconcileSpritesOnce().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[cac] sprite reconciler: tick failed: ${msg}\n`);
      });
    }
    if (!this.usageLedgerSweepTimer && this.spendLedger.configured) {
      const intervalMs = this.spriteReaperIntervalMs > 0 ? this.spriteReaperIntervalMs : 60_000;
      this.usageLedgerSweepTimer = setInterval(() => {
        void this.sweepUsageLedger().catch(() => undefined);
      }, intervalMs);
      this.usageLedgerSweepTimer.unref();
      void this.sweepUsageLedger().catch(() => undefined);
    }
  }

  /**
   * Narrowed Sprites listing method, or null when unavailable/uncapable.
   * Shared by the reconciler provider and the quota read.
   */
  private spritesLister<K extends "listSessionVms" | "listCheckpointVms" | "listQuotaVms">(
    method: K,
  ): ComputeProvider[K] | null {
    const sprites = this.providers.get(SPRITES_PROVIDER_NAME);
    if (!sprites?.available()) return null;
    const fn = sprites[method];
    if (!fn) return null;
    return ((...args: unknown[]): unknown => (fn as (...a: unknown[]) => unknown).call(sprites, ...args)) as ComputeProvider[K];
  }

  private bootTenants(): string[] {
    return [...new Set([this.tenantId, ...this.store.listTenants()])];
  }

  private hasActivePublish(): boolean {
    for (const _pub of this.publishingEnvs.values()) return true;
    return false;
  }

  /** Narrowed Sprites provider for the reconciler, or null when unavailable/uncapable. */
  private spriteReaperProvider(): SpriteReconcilerProvider | null {
    const listSessionVms = this.spritesLister("listSessionVms");
    if (!listSessionVms) return null;
    const sprites = this.providers.get(SPRITES_PROVIDER_NAME)!;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- captured narrowed method, bound explicitly via .call below
    const { destroyByRef } = sprites;
    if (!destroyByRef) return null;
    return {
      listSessionVms,
      destroyByRef: (providerRef: string) => destroyByRef.call(sprites, providerRef),
    };
  }

  async waitForBootSweep(): Promise<{ reapedVms: number; failedEnvs: string[] }> {
    return this.bootSweepPromise ?? { reapedVms: 0, failedEnvs: [] };
  }

  async shutdown(): Promise<void> {
    const inflight: Promise<void>[] = [];
    for (const l of this.live.values()) {
      inflight.push(l.agent.close());
      if (l.provisioning) {
        l.abortProvisioning?.abort();
        if (l.provisioningPromise) inflight.push(l.provisioningPromise);
      }
    }
    for (const pub of this.publishingEnvs.values()) {
      pub.abortController.abort();
      if (pub.promise) inflight.push(pub.promise);
    }
    if (this.bootSweepPromise) {
      inflight.push(this.bootSweepPromise.then(() => undefined));
    }
    if (this.spriteReaperTimer) {
      clearInterval(this.spriteReaperTimer);
      this.spriteReaperTimer = null;
    }
    if (this.usageLedgerSweepTimer) {
      clearInterval(this.usageLedgerSweepTimer);
      this.usageLedgerSweepTimer = null;
    }
    for (const live of this.live.values()) this.clearHoldHeartbeat(live);
    if (this.spriteReconciler.inflight) {
      inflight.push(this.spriteReconciler.inflight.then(() => undefined));
    }
    if (inflight.length > 0) await Promise.allSettled(inflight);
    this.pump.stop();
    await this.pump.drain();
    for (const engine of this.wakeByTenant.values()) engine.stop();
    for (const entry of this.vaultDeks.values()) entry.dek.fill(0);
    this.vaultDeks.clear();
    this.broker.close();
    this.store.close();
  }

  /**
   * Account surface for the acting principal (ENC-804): identity kind
   * plus the entitlement gate verdict. Read-only: a tenant status read
   * consults the override list, the definitive-only cache, and the
   * client exactly like a spend check, and mutates nothing beyond the
   * cache entries a definitive answer already records. Break-glass
   * principals report "operator" and bypass the gate by design. The
   * Firebase dashboard operator kind reports kind "operator" with its
   * own tenant entitlement verdict: the admin claim grants the
   * operator surfaces, and the spend gate still applies to it.
   */
  async getAccount(principal: Principal): Promise<{
    tenantId: string;
    kind: "tenant" | "operator";
    entitlement: EntitlementStatus;
    managementApiVersion: typeof MANAGEMENT_API_VERSION;
  }> {
    if (isOwnerBreakglass(principal)) {
      return {
        tenantId: principal.tenantId,
        kind: "operator",
        entitlement: "operator",
        managementApiVersion: MANAGEMENT_API_VERSION,
      };
    }
    if (isDashboardOperator(principal)) {
      return {
        tenantId: principal.tenantId,
        kind: "operator",
        entitlement: await this.entitlementGate.status(principal),
        managementApiVersion: MANAGEMENT_API_VERSION,
      };
    }
    return {
      tenantId: principal.tenantId,
      kind: "tenant",
      entitlement: await this.entitlementGate.status(principal),
      managementApiVersion: MANAGEMENT_API_VERSION,
    };
  }

  providerStatus(): { name: string; available: boolean; reason: string | null }[] {
    return [...this.providers.values()].map((p) => ({
      name: p.name,
      available: p.available(),
      reason: p.unavailableReason(),
    }));
  }

  /**
   * Sprite quota snapshot for the operator system surface: session
   * sprites plus retained checkpoint source sprites currently listed
   * by the Sprites provider against the free plan cap. Checkpoint
   * holders carry kind "checkpoint" and session_id null (a source
   * sprite is not a session). A session holder's session_id comes
   * from the session registry's exact provider_ref row; names that
   * do not parse as session sprites (or have no registry row) report
   * session_id null and still count. Display only: this snapshot
   * never gates publish or session creation.
   * Provider unavailable, uncapable, or a failed session listing all
   * report the stable empty shape (or the stale snapshot) so the
   * surface never breaks on this read; a failed checkpoint listing
   * degrades to the session-only count. Successful snapshots are
   * cached for SPRITE_QUOTA_CACHE_TTL_MS with a single-flight guard
   * (the dashboard polls /api/system on every refresh tick, and each
   * poll would otherwise issue an external Sprites listing); a
   * failed session listing serves the stale snapshot when one exists.
   */
  async listSpriteQuota(): Promise<SpriteQuota> {
    const empty: SpriteQuota = { limit: SPRITES_FREE_PLAN_LIMIT, in_use: 0, checkpoint_in_use: 0, holders: [] };
    const now = Date.now();
    if (this.spriteQuotaCache && now < this.spriteQuotaCache.expiresAt) {
      return this.spriteQuotaCache.value;
    }
    if (!this.spriteQuotaInflight) {
      this.spriteQuotaInflight = (async (): Promise<SpriteQuota> => {
        const refs = buildSessionRefMap(
          this.store.listSessionProviderRefs(SPRITES_PROVIDER_NAME),
        );
        const sessionHoldersOf = (vms: ProviderVmRef[]): SpriteQuotaHolder[] =>
          vms.map((vm) => {
            const name = vm.label ?? vm.provider_ref;
            const parsed = parseSessionSpriteName(name);
            return {
              name,
              session_id: parsed
                ? (refs.get(vm.provider_ref)?.sessionId ?? refs.get(name)?.sessionId ?? null)
                : null,
              kind: "session" as const,
            };
          });
        const checkpointHoldersOf = (vms: ProviderVmRef[]): SpriteQuotaHolder[] =>
          vms.map((vm) => ({ name: vm.label ?? vm.provider_ref, session_id: null, kind: "checkpoint" as const }));
        const finish = (sessionHolders: SpriteQuotaHolder[], checkpointHolders: SpriteQuotaHolder[], cacheIt: boolean): SpriteQuota => {
          const holders = [...sessionHolders, ...checkpointHolders];
          const value: SpriteQuota = {
            limit: SPRITES_FREE_PLAN_LIMIT,
            in_use: holders.length,
            checkpoint_in_use: checkpointHolders.length,
            holders,
          };
          if (cacheIt) this.spriteQuotaCache = { value, expiresAt: Date.now() + SPRITE_QUOTA_CACHE_TTL_MS };
          return value;
        };
        // Single-fetch provider: one listing partitioned by kind.
        const listQuotaVms = this.spritesLister("listQuotaVms");
        if (listQuotaVms) {
          let partitioned: { sessions: ProviderVmRef[]; checkpoints: ProviderVmRef[] };
          try {
            partitioned = await listQuotaVms();
          } catch {
            return this.spriteQuotaCache?.value ?? empty;
          }
          return finish(sessionHoldersOf(partitioned.sessions), checkpointHoldersOf(partitioned.checkpoints), true);
        }
        const listSessionVms = this.spritesLister("listSessionVms");
        if (!listSessionVms) return empty;
        let vms: ProviderVmRef[];
        try {
          vms = await listSessionVms();
        } catch {
          return this.spriteQuotaCache?.value ?? empty;
        }
        // Checkpoint listing is secondary: failure degrades to the
        // session-only count, returned uncached so the next poll retries.
        let checkpointHolders: SpriteQuotaHolder[] = [];
        let degraded = false;
        const listCheckpointVms = this.spritesLister("listCheckpointVms");
        if (listCheckpointVms) {
          try {
            checkpointHolders = checkpointHoldersOf(await listCheckpointVms());
          } catch {
            degraded = true;
          }
        }
        return finish(sessionHoldersOf(vms), checkpointHolders, !degraded);
      })().finally(() => {
        this.spriteQuotaInflight = null;
      });
    }
    return this.spriteQuotaInflight;
  }

  /** Whether a wake webhook target is configured (never the URL itself). */
  isWakeWebhookConfigured(): boolean {
    return Boolean(this.wakeWebhookOpts?.url);
  }

  /** Resolved per-tenant event budget in bytes, or null when unlimited. */
  getTenantEventBudgetBytes(): number | null {
    return this.store.getTenantEventBudgetBytes();
  }

  /**
   * Set the per-tenant event budget at runtime (ENC-1005 admin surface).
   * Operator-gating lives in the dashboard routes; this method assumes an
   * operator caller. Applies immediately, in memory only until restart:
   * cac.json / env remain the boot source. Null clears the cap. Validates
   * positive-or-null (throws otherwise, before anything is recorded).
   *
   * Audit ordering (ack only after persist): validate, durably append
   * the admin.audit event, then apply the in-memory change. If the
   * audit append throws, the budget is never applied and the error
   * propagates to the caller, so a successful response always means
   * the change is both applied and on the durable record. The stderr
   * line below is kept as well for operational visibility in the
   * operator log; the duplication with the durable event is
   * intentional (different audiences: log tail vs event record).
   */
  setTenantEventBudgetBytes(bytes: number | null): number | null {
    if (!isValidTenantEventBudgetBytes(bytes)) {
      throw new Error("tenant event budget bytes must be a positive integer or null");
    }
    this.store.appendAuditEvent(this.tenantId, {
      action: bytes === null ? "tenant_event_budget_cleared" : "tenant_event_budget_set",
      budget_bytes: bytes,
      actor_tenant_id: this.tenantId,
    });
    const applied = this.store.setTenantEventBudgetBytes(bytes);
    process.stderr.write(
      `[cac] admin audit: tenant_event_budget_bytes set to ${applied === null ? "null" : String(applied)} by operator tenant ${this.tenantId} at ${new Date().toISOString()}\n`,
    );
    return applied;
  }

  /**
   * Resolved rate card for the ENC-1005 admin surface: version plus each
   * provider price converted from per-minute micros to per-hour micros.
   * Assumes an operator caller (gated at the route layer).
   */
  getAdminRateCard(): {
    version: string;
    currency: string;
    providers: { provider: string; micros_per_hour: number }[];
  } {
    return {
      version: this.rateCard.version,
      currency: this.rateCard.currency,
      providers: Object.entries(this.rateCard.perMinuteMicros)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([provider, perMinute]) => ({ provider, micros_per_hour: perMinute * 60 })),
    };
  }

  /**
   * Read-only vault / Secret Manager status for the ENC-1005 admin surface.
   * Assumes an operator caller (gated at the route layer). Project id comes
   * from the secretManagerProjectId option, falling back to the declared
   * projectId on the secret manager client. Names and identifiers only,
   * never values. Per-tenant vault presence is omitted: the catalog cache
   * is a short-TTL in-memory cache, so its contents would misreport presence.
   */
  getVaultStatus(): {
    secret_manager_configured: boolean;
    project_id: string | null;
  } {
    const configured = Boolean(this.secretManager);
    const fromClient = this.secretManager?.projectId;
    return {
      secret_manager_configured: configured,
      project_id: configured
        ? (this.secretManagerProjectId ?? (typeof fromClient === "string" && fromClient !== "" ? fromClient : null))
        : null,
    };
  }

  /** Sprite reconciler status for the ENC-1005 admin surface (thin delegate). */
  getReconcilerStatus(): {
    last_run_at: string | null;
    last_reaped: number;
    inflight: boolean;
    candidates: number;
    recent_reaps: RecentReap[];
    zombie_sessions_reaped: number;
    recent_zombie_reaps: RecentZombieReap[];
  } {
    return this.spriteReconciler.getStatus();
  }

  /**
   * Per-tenant admin rollups for the ENC-1005 admin surface: stored event
   * counts and payload bytes (the store stats path) plus usage totals.
   * The trailing-30-day window selects by settlement date (stopped_at,
   * ENC-1143); the current calendar-month window keeps the ENC-810
   * started_at basis. Metered and legacy pre-metering records report
   * in disjoint fields (see AdminUsageSummary). Assumes an operator
   * caller (gated at the route layer).
   */
  getAdminTenantRollups(): {
    tenants: {
      tenant_id: string;
      events: number;
      payload_bytes: number;
      usage: AdminUsageSummary;
      current: AdminUsageSummary;
      /** True when both windows selected the identical record set for this tenant. */
      usage_windows_identical: boolean;
      rate_card_version: string;
    }[];
    period: { from: string; to: string };
    currentPeriod: { from: string; to: string };
    periodBasis: UsageWindowBasis;
    currentPeriodBasis: UsageWindowBasis;
    totalCurrent: AdminTenantTotals;
    budget_bytes: number | null;
    rate_card: {
      version: string;
      currency: string;
      providers: { provider: string; micros_per_hour: number }[];
    };
  } {
    const storageByTenant = new Map(this.store.getStorageStats().tenants.map((t) => [t.tenantId, t]));
    const tenantIds = [...new Set([this.tenantId, ...this.store.listTenants(), ...storageByTenant.keys()])].sort();
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);
    const period = { from: from.toISOString(), to: to.toISOString() };
    const currentPeriod = defaultUsagePeriod();
    const toUsageSummary = (usage: TenantUsage): AdminUsageSummary => ({
      sessions: usage.totals.sessions,
      minutes: usage.totals.minutes,
      active_minutes: usage.totals.activeMinutes,
      cost_micros: usage.totals.costMicros,
      currency: usage.currency,
      legacy_sessions: usage.legacy.sessions,
      legacy_minutes: usage.legacy.minutes,
      legacy_cost_micros: usage.legacy.costMicros,
      by_rate_card: usage.byRateCard.map((row) => ({
        rate_card_version: row.rateCardVersion,
        currency: row.currency,
        sessions: row.sessions,
        active_minutes: row.activeMinutes,
        cost_micros: row.costMicros,
      })),
      window_basis: usage.windowBasis,
    });
    const tenants = tenantIds.map((tenantId) => {
      const storage = storageByTenant.get(tenantId);
      // Fetch each window once: the summary and the record-key set for
      // the identical-windows check both derive from the same array.
      const trailingRecords = this.store.listMeteringRecords(tenantId, period.from, period.to, { windowBasis: "stopped_at" });
      const currentRecords = this.store.listMeteringRecords(tenantId, currentPeriod.from, currentPeriod.to, { windowBasis: "started_at" });
      const trailingKeys = new Set(trailingRecords.map((r) => `${r.sessionId}\0${r.kind}`));
      const currentKeys = new Set(currentRecords.map((r) => `${r.sessionId}\0${r.kind}`));
      const usageWindowsIdentical =
        trailingKeys.size === currentKeys.size && [...trailingKeys].every((k) => currentKeys.has(k));
      const toTenantUsage = (
        windowPeriod: { from: string; to: string },
        records: typeof trailingRecords,
        windowBasis: UsageWindowBasis,
      ): TenantUsage => ({
        tenantId,
        period: windowPeriod,
        rateCardVersion: this.rateCard.version,
        currency: this.rateCard.currency,
        ...summarizeMeteringRecords(records, windowBasis),
      });
      return {
        tenant_id: tenantId,
        events: storage?.events ?? 0,
        payload_bytes: storage?.payloadBytes ?? 0,
        usage: toUsageSummary(toTenantUsage(period, trailingRecords, "stopped_at")),
        current: toUsageSummary(toTenantUsage(currentPeriod, currentRecords, "started_at")),
        usage_windows_identical: usageWindowsIdentical,
        rate_card_version: this.rateCard.version,
      };
    });
    const currencies = new Set(tenants.map((t) => t.current.currency));
    const singleCurrency = currencies.size === 1;
    const totalCurrent: AdminTenantTotals = {
      events: tenants.reduce((sum, t) => sum + t.events, 0),
      payload_bytes: tenants.reduce((sum, t) => sum + t.payload_bytes, 0),
      sessions: tenants.reduce((sum, t) => sum + t.current.sessions, 0),
      minutes: singleCurrency ? tenants.reduce((sum, t) => sum + t.current.minutes, 0) : null,
      active_minutes: singleCurrency ? tenants.reduce((sum, t) => sum + t.current.active_minutes, 0) : null,
      cost_micros: singleCurrency ? tenants.reduce((sum, t) => sum + t.current.cost_micros, 0) : null,
      legacy_sessions: tenants.reduce((sum, t) => sum + t.current.legacy_sessions, 0),
      legacy_minutes: singleCurrency ? tenants.reduce((sum, t) => sum + t.current.legacy_minutes, 0) : null,
      legacy_cost_micros: singleCurrency ? tenants.reduce((sum, t) => sum + t.current.legacy_cost_micros, 0) : null,
      currency: singleCurrency ? (tenants[0]?.current.currency ?? null) : null,
    };
    return {
      tenants,
      period,
      currentPeriod,
      periodBasis: "stopped_at",
      currentPeriodBasis: "started_at",
      totalCurrent,
      budget_bytes: this.getTenantEventBudgetBytes(),
      rate_card: this.getAdminRateCard(),
    };
  }

  /**
   * Storage snapshot for the operator system surface (ENC-812): the
   * store's per-tenant counts and file sizes plus free bytes on the
   * dataDir volume (workspaces and the local broker share it). Operator
   * principals only, mirroring getAccount's break-glass read; the
   * dashboard route additionally 404s tenant principals before calling.
   */
  getStorageStats(principal: Principal): StorageStats & { dataDirFreeBytes: number | null } {
    if (!isDashboardOperator(principal)) {
      throw new Error("storage stats are operator-only");
    }
    let dataDirFreeBytes: number | null = null;
    try {
      const stats = statfsSync(this.dataDir);
      dataDirFreeBytes = Number(stats.bavail) * Number(stats.bsize);
    } catch {
      dataDirFreeBytes = null;
    }
    return { ...this.store.getStorageStats(), dataDirFreeBytes };
  }

  private resolveDefaultProvider(): string {
    const local = this.providers.get("local");
    if (local?.available()) return "local";
    const available = [...this.providers.values()].filter((p) => p.available());
    if (available.length === 1) return available[0].name;
    if (available.length > 1) {
      throw new Error(
        `local provider is disabled and multiple providers are available (${available.map((p) => p.name).join(", ")}); specify provider explicitly`,
      );
    }
    throw new Error("no compute provider is available; configure a provider before creating a session");
  }

  /**
   * ENC-811 seam: report one impending provider spend right before the
   * provider creates its VM. The observer may throw (or reject); spend
   * proceeds either way, so a broken observer never breaks a session.
   */
  private notifySpend(event: SpendObserverEvent): void {
    if (!this.spendObserver) return;
    const report = (err: unknown): void => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] spend observer failed (${event.kind}): ${msg}\n`);
    };
    try {
      const result = this.spendObserver(event);
      if (result && typeof result.then === "function") result.catch(report);
    } catch (err) {
      report(err);
    }
  }

  /** ENC-811: reserve before provider spend. Break-glass principals
   * fund their own compute and skip the pool, matching the entitlement
   * gate. An absent gate denies tenant and operator spend (fail closed).
   * Any ledger failure throws and denies the create. */
  private async reserveLedger(args: { key: string; principal: Principal; provider: string }): Promise<void> {
    await this.spendLedger.reserve({ key: args.key, principal: args.principal, provider: args.provider, card: this.rateCard });
  }

  /** ENC-811: one owned reserve protocol for every provider spend.
   * Reserve, run the create, then optionally the post-create
   * transaction. Create failure releases the hold. A later failure
   * uses the shared abandon path: settle if a session record exists,
   * otherwise release, then destroy the VM. */
  private async withLedgerReservation(args: {
    key: string;
    principal: Principal;
    provider: string;
    create: () => Promise<ProviderSession>;
    run?: undefined;
  }): Promise<ProviderSession>;
  private async withLedgerReservation<T>(args: {
    key: string;
    principal: Principal;
    provider: string;
    tenantId: string;
    compute: ComputeProvider;
    create: () => Promise<ProviderSession>;
    run: (providerSession: ProviderSession) => Promise<T>;
  }): Promise<T>;
  private async withLedgerReservation<T>(args: {
    key: string;
    principal: Principal;
    provider: string;
    tenantId?: string;
    compute?: ComputeProvider;
    create: () => Promise<ProviderSession>;
    run?: (providerSession: ProviderSession) => Promise<T>;
  }): Promise<T | ProviderSession> {
    await this.reserveLedger({ key: args.key, principal: args.principal, provider: args.provider });
    let providerSession: ProviderSession;
    try {
      providerSession = await args.create();
    } catch (err) {
      this.releaseLedger(args.key);
      throw err;
    }
    if (!args.run) return providerSession;
    try {
      return await args.run(providerSession);
    } catch (err) {
      if (args.tenantId && args.compute) {
        await this.abandonFailedCreate({
          tenantId: args.tenantId, sessionId: args.key, provider: args.compute, providerSession,
        });
      } else {
        this.releaseLedger(args.key);
        await args.compute?.destroySession(providerSession).catch(() => undefined);
      }
      throw err;
    }
  }

  /** Publish verification cleanup: release when the VM never started,
   * otherwise settle the verify lifetime. */
  private finishVerifyReservation(args: {
    verifySessionId: string;
    verifySession: ProviderSession | null;
    verifyStartedAt: string | null;
    tenantId: string;
    environment: string;
    provider: string;
    setupSessionId: string;
    targetVersion: number;
    scriptRevision: number;
  }): void {
    if (!args.verifySession || !args.verifyStartedAt) {
      this.spendLedger.release(args.verifySessionId);
      return;
    }
    this.settleVerify({
      tenantId: args.tenantId,
      environment: args.environment,
      provider: args.provider,
      startedAt: args.verifyStartedAt,
      stoppedAt: new Date().toISOString(),
      source: "publish",
      attribution: {
        setupSessionId: args.setupSessionId,
        verifySessionId: args.verifySessionId,
        targetVersion: args.targetVersion,
        scriptRevision: args.scriptRevision,
      },
    });
  }

  /** ENC-811: final ledger accounting from a metering record. Fire and
   * forget: failures keep the hold for the gate sweeper, and a daemon
   * crash leaves the server hold to expire on its TTL. */
  private settleLedger(key: string, costMicros: number, outcome: "completed" | "aborted"): void {
    this.spendLedger.settle(key, costMicros, outcome);
  }

  /** ENC-811: release a hold whose provider create never completed. */
  private releaseLedger(key: string): void {
    this.spendLedger.release(key);
  }

  /** Shared cleanup when provider create succeeded and a later step failed. */
  private async abandonFailedCreate(args: {
    tenantId: string;
    sessionId: string;
    provider: ComputeProvider;
    providerSession: ProviderSession;
  }): Promise<void> {
    const live = this.live.get(args.tenantId, args.sessionId);
    if (live) this.clearHoldHeartbeat(live);
    this.live.delete(args.tenantId, args.sessionId);
    const hasRecord = this.store.getSessionRecord(args.tenantId, args.sessionId) !== null;
    if (hasRecord) {
      this.settleSession(args.tenantId, args.sessionId, new Date().toISOString(), "bootstrap-failure");
      // CAC-95: a registered run session's outbox still sweeps
      // before this destroy. The sweep's kind guard keeps setup
      // sessions out; it never throws into the cleanup.
      // Artifacts-only here: no settle diff is taken at this site.
      await this.captureSessionArtifactsNow(args.tenantId, args.sessionId, args.providerSession.channel);
    } else {
      this.releaseLedger(args.sessionId);
    }
    await args.provider.destroySession(args.providerSession).catch(() => undefined);
  }

  /** ENC-811: lifetime-cap sweep, for the ledger interval and tests.
   * VM teardown runs even when settle fails, so provider spend cannot
   * outlive the cap while the ledger is down. Failed stops stay queued
   * until the live session or publish verification is gone. */
  async sweepUsageLedger(): Promise<{ settled: string[] }> {
    if (!this.spendLedger.configured) return { settled: [] };
    const expired = this.spendLedger.expiredHolds();
    for (const row of expired) {
      this.pendingLedgerStops.set(row.key, row.tenantId);
    }
    for (const live of this.live.values()) {
      if (!live.ledgerRequired) continue;
      const sessionId = live.agent.sessionId;
      if (this.pendingLedgerStops.has(sessionId)) continue;
      const held = await this.spendLedger.extendHold(sessionId, this.rateCard);
      if (!held) this.pendingLedgerStops.set(sessionId, live.tenantId);
    }
    for (const [key, tenantId] of [...this.pendingLedgerStops.entries()]) {
      if (this.live.has(tenantId, key)) {
        await this.checkpointStopSession(key, "ledger", tenantPrincipal(tenantId)).catch(() => undefined);
      }
      for (const pub of this.publishingEnvs.values()) {
        if (pub.verifySessionId === key) pub.abortController.abort();
      }
      const publishLive = [...this.publishingEnvs.values()].some((pub) => pub.verifySessionId === key);
      if (!this.live.has(tenantId, key) && !publishLive) this.pendingLedgerStops.delete(key);
    }
    const { settled } = await this.spendLedger.sweep();
    const keys = new Set([...expired.map((row) => row.key), ...settled.map((row) => row.key)]);
    return { settled: [...keys] };
  }

  /**
   * Active ms for one settlement, derived from the persisted session
   * events (ENC-1140). Verify VMs run the publish script provider-side
   * with no session event log under the verify id, and a registered
   * session can settle with fewer than two usable events persisted;
   * metering owns that fallback policy (wall-clock lifetime).
   */
  private activeMsForSettlement(tenantId: string, sessionId: string, startedAt: string, stoppedAt: string): number {
    return settlementActiveMs(this.store.getEvents(tenantId, sessionId), startedAt, stoppedAt);
  }

  /**
   * ENC-810 settlement seam (ENC-809 reconciler calls this with
   * source "reconcile"; nothing wires billing there yet): record one
   * session lifetime under the current card. Idempotent, and NEVER
   * throws into callers (logs and continues like notifySpend), so
   * settlement can never break stop or publish.
   */
  settleSession(
    tenantId: string,
    sessionId: string,
    stoppedAtIso: string,
    source: MeteringSource = "stop",
  ): boolean {
    try {
      const reg = this.store.getSessionRecord(tenantId, sessionId);
      if (!reg) return false;
      const record = buildMeteringRecord({
        tenantId,
        sessionId,
        kind: reg.kind === "setup" ? "setup" : "session",
        environment: reg.environment,
        provider: reg.provider,
        startedAt: reg.created_at,
        stoppedAt: stoppedAtIso,
        activeMs: this.activeMsForSettlement(tenantId, sessionId, reg.created_at, stoppedAtIso),
        source,
        card: this.rateCard,
      });
      const inserted = this.store.insertMeteringRecord(record);
      if (inserted) this.settleLedger(sessionId, record.costMicros, source === "stop" ? "completed" : "aborted");
      return inserted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] metering settle failed (${source}, session ${sessionId}): ${msg}\n`);
      return false;
    }
  }

  /**
   * ENC-810: settle one publish-verification VM lifetime as a kind
   * "verify" record keyed by the verify session id, carrying publish
   * attribution. Same never-throws contract as settleSession. Callers
   * invoke this only when the verify VM was actually created.
   */
  private settleVerify(args: {
    tenantId: string;
    environment: string;
    provider: string;
    startedAt: string;
    stoppedAt: string;
    source: MeteringSource;
    attribution: PublishAttribution;
  }): boolean {
    try {
      const verifyRecord = buildMeteringRecord({
          tenantId: args.tenantId,
          sessionId: args.attribution.verifySessionId,
          kind: "verify",
          environment: args.environment,
          provider: args.provider,
          startedAt: args.startedAt,
          stoppedAt: args.stoppedAt,
          activeMs: this.activeMsForSettlement(args.tenantId, args.attribution.verifySessionId, args.startedAt, args.stoppedAt),
          source: args.source,
          attribution: args.attribution,
          card: this.rateCard,
      });
      const inserted = this.store.insertMeteringRecord(verifyRecord);
      if (inserted) this.settleLedger(args.attribution.verifySessionId, verifyRecord.costMicros, "completed");
      return inserted;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] metering settle failed (${args.source}, verify ${args.attribution.verifySessionId}): ${msg}\n`);
      return false;
    }
  }

  /**
   * Usage for the acting principal's tenant only (ENC-810); operators
   * likewise see only their own tenant. Period is started_at in
   * [from, to), defaulting to the current UTC month. Throws on an
   * invalid period (the dashboard maps that to 400).
   */
  getUsage(principal: Principal, opts?: { from?: string; to?: string }): TenantUsage {
    return this.getUsageForTenant(principal.tenantId, opts);
  }

  /** Usage computation for one tenant. */
  private getUsageForTenant(
    tenantId: string,
    opts?: { from?: string; to?: string; windowBasis?: UsageWindowBasis },
  ): TenantUsage {
    const defaults = defaultUsagePeriod();
    const from = opts?.from ?? defaults.from;
    const to = opts?.to ?? defaults.to;
    const fromMs = Date.parse(from);
    const toMs = Date.parse(to);
    if (Number.isNaN(fromMs) || Number.isNaN(toMs) || fromMs >= toMs) {
      throw new Error("invalid usage period: from/to must be ISO timestamps with from < to");
    }
    // The store filters the window-basis column lexicographically and
    // stored values are canonical toISOString() form, so normalize the
    // bounds to that form: date-only, offset, and no-milliseconds inputs
    // then select the window actually parsed here, and the echoed period
    // states that window.
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();
    const usage = this.store.queryUsage(tenantId, fromIso, toIso, { windowBasis: opts?.windowBasis });
    return {
      tenantId,
      period: { from: fromIso, to: toIso },
      rateCardVersion: this.rateCard.version,
      currency: this.rateCard.currency,
      ...usage,
    };
  }

  /**
   * Resolve a named environment to its published replay. The acting
   * tenant's own fold is inspected once, without exception-driven
   * control flow: a usable own environment replays directly; otherwise
   * the own-path error (unknown / not-published / archived / provider /
   * SHA, in that precedence) stands unless a curated view exists, in
   * which case the curated snapshot replays through the identical
   * provider/SHA validation. Without a curated view the own-path error
   * is thrown verbatim, so a non-curated operator environment reads
   * exactly like a name that does not exist.
   */
  private resolveEnvironmentReplay(
    environment: string,
    principal: Principal,
    requestedProvider: string | undefined,
  ): PublishedReplay {
    const tenantId = principal.tenantId;
    let ownError = new Error(
      `unknown environment: ${environment} — named environments are created through the setup flow (env.setup_start) and must be published before use`,
    );
    if (this.store.getEnvironment(tenantId, environment)) {
      const ownState = this.store.foldEnvironmentState(tenantId, environment);
      if (!hasPublishedSnapshot(ownState)) {
        ownError = new Error(
          `environment ${environment} is not published (status: ${ownState?.status ?? "unknown"}); sessions can only start from a published environment`,
        );
      } else if (ownState.archived) {
        ownError = new Error(`environment ${environment} is archived; unarchive it before starting sessions`);
      } else {
        const publishedProvider = ownState.published_provider ?? ownState.provider;
        if (requestedProvider && requestedProvider !== publishedProvider) {
          ownError = new Error(
            `environment ${environment} was published for provider ${publishedProvider}, not ${requestedProvider}`,
          );
        } else if (sha256Hex(ownState.published_script) !== ownState.published_script_sha256) {
          ownError = new Error(`environment ${environment} published script sha256 mismatch`);
        } else {
          return {
            script: ownState.published_script,
            sha256: ownState.published_script_sha256,
            revision: ownState.published_script_revision,
            provider: publishedProvider,
            checkpoint: publishedCheckpointFor(ownState),
          };
        }
      }
    }
    const curated = this.curatedEnvironmentFor(environment, principal);
    if (!curated) throw ownError;
    return this.resolvePublishedReplay(curated, environment, requestedProvider);
  }

  /**
   * Provider-match and SHA-256 recompute for a state already known to
   * carry a published snapshot. createSession's curated path reaches
   * this directly (curatedEnvironmentFor only returns runnable
   * snapshots), so provider/SHA validation runs exactly once on
   * whatever state is replayed instead of re-running the snapshot
   * checks the curated projection already applied.
   */
  private resolvePublishedReplay(
    envState: PublishedEnvironmentState,
    environment: string,
    requestedProvider: string | undefined,
  ): PublishedReplay {
    const publishedProvider = envState.published_provider ?? envState.provider;
    if (requestedProvider && requestedProvider !== publishedProvider) {
      throw new Error(
        `environment ${environment} was published for provider ${publishedProvider}, not ${requestedProvider}`,
      );
    }
    const actualSha = sha256Hex(envState.published_script);
    if (actualSha !== envState.published_script_sha256) {
      throw new Error(`environment ${environment} published script sha256 mismatch`);
    }
    return {
      script: envState.published_script,
      sha256: envState.published_script_sha256,
      revision: envState.published_script_revision,
      provider: publishedProvider,
      checkpoint: publishedCheckpointFor(envState),
    };
  }

  /**
   * Whether this principal may see the curated fallback for this name
   * (ENC-806, ENC-1127): a tenant or dashboard operator principal other
   * than the operating tenant, for an allowlisted slug. Break-glass
   * principals and the operating tenant itself are never eligible —
   * they own the curated environments. Shared by curatedEnvironmentFor
   * (read/run visibility) and startSetupSession's reservation (eligible
   * tenants are exactly those who may not create the slug).
   */
  private maySeeCuratedEnvironment(name: string, principal: Principal): boolean {
    return (
      isTenantAccount(principal) &&
      principal.tenantId !== this.tenantId &&
      isCuratedEnvironmentSlug(name)
    );
  }

  /**
   * Curated read/run fallback (ENC-806): the operating tenant's folded
   * state for an allowlisted slug, projected to its published snapshot
   * and annotated for a tenant principal. Returns null unless the
   * principal is a tenant other than the operating tenant, the slug is
   * allowlisted, and the operator fold is published and not archived.
   * The projection is built field by field (projectCuratedEnvironment),
   * so operator-only state never reaches the tenant view. Decisions
   * never use this view; only reads and session replay do.
   */
  private curatedEnvironmentFor(name: string, principal: Principal): PublishedEnvironmentState | null {
    if (!this.maySeeCuratedEnvironment(name, principal)) return null;
    const operatorState = this.store.foldEnvironmentState(this.tenantId, name);
    if (!hasRunnablePublishedSnapshot(operatorState)) return null;
    return projectCuratedEnvironment(operatorState);
  }

  /**
   * Restore source for a published checkpoint (ENC-1080), or null when
   * the kill-switch is off, the checkpoint is absent, or the provider
   * cannot fork from checkpoints. Checkpoint/script agreement is
   * already encoded by publishedCheckpointFor.
   */
  private restoreSourceFor(checkpoint: PublishedCheckpoint | null, provider: ComputeProvider): CheckpointSource | null {
    if (!this.spriteCheckpointEnabled || checkpoint === null) return null;
    if (typeof provider.createSessionFromCheckpoint !== "function") return null;
    return { source_ref: checkpoint.source_ref, checkpoint_id: checkpoint.ref };
  }

  /**
   * Fork-restore attempt for createSession (ENC-1080): re-checks the
   * provider capability, forks, and captures the fork window. Any
   * failure is logged and reported as fallback (the provider cleans
   * up its own partial fork); the caller then takes the replay path.
   * One failure class never falls back (ENC-1123): a provider-fatal
   * error (ProviderFatalError at the provider interface; the Sprites
   * generation error is its current member) is a misconfiguration
   * with a one-time fix, so it fails the create closed and loud
   * instead of degrading to replay.
   */
  private async tryRestoreCheckpoint(args: {
    provider: ComputeProvider;
    spec: SessionSpec;
    restoreSource: CheckpointSource;
    environment: string;
  }): Promise<
    | { fallback: false; session: ProviderSession; window: { startMs: number; endMs: number } }
    | { fallback: true; restoreFallback: Omit<RestoreFallbackInfo, "at"> | null }
  > {
    const { provider, spec, restoreSource, environment } = args;
    if (typeof provider.createSessionFromCheckpoint !== "function") return { fallback: true, restoreFallback: null };
    const startMs = Date.now();
    try {
      const session = await provider.createSessionFromCheckpoint(spec, restoreSource);
      return { fallback: false, session, window: { startMs, endMs: Date.now() } };
    } catch (err) {
      const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
      if (isProviderFatalError(err)) {
        this.telemetry.log("ERROR", `checkpoint restore refused environment=${environment} checkpoint=${restoreSource.checkpoint_id} error=${detail}`, {environment, checkpoint_ref: restoreSource.checkpoint_id});
        throw err;
      }
      this.telemetry.log("WARN", `checkpoint restore fork failed environment=${environment} checkpoint=${restoreSource.checkpoint_id} error=${detail}`, {environment, checkpoint_ref: restoreSource.checkpoint_id});
      // ENC-1118: the caller records the attempt on the session state,
      // so the fallback reason survives without telemetry.
      return { fallback: true, restoreFallback: { checkpoint_ref: restoreSource.checkpoint_id, error: detail } };
    }
  }

  async createSession(args: {
    environment?: string;
    project?: string;
    provider?: string;
    /** Optional branch to check out on a fresh/branch start for a repo-bound environment (CAC-120). */
    branch?: string;
    /** Optional explicit session checkpoint id to fork from (CAC-120); never falls back silently. */
    checkpoint_id?: string;
    /** Agent-supplied plain-language name for the work (ENC-1011); normalized, null when unnamed. */
    title?: string | null;
    /**
     * Acting principal. Required: the tenant for every store, provider,
     * outbox, and vault call in this operation comes from it. Transports
     * supply it (MCP stdio/HTTP, dashboard); direct callers pass a
     * break-glass principal built at their own boundary.
     */
    principal: Principal;
  }): Promise<{
    session_id: string;
    environment: string;
    project: string;
    provider: string;
    workdir: string;
    status: "provisioning" | "running";
    /** Guest path of the vault bootstrap token file (path only, never the token), or null when delivery failed. */
    vault_bootstrap_file: string | null;
    /** Normalized agent-supplied name (ENC-1011) as stored, or null when unnamed. */
    title: string | null;
    /** Relative workspace directory holding files the user should keep (CAC-94). */
    outbox_dir: typeof SESSION_OUTBOX_DIR;
    /** Session guidance describing the workspace outbox contract (CAC-94). */
    outbox_guidance: string;
    /** Present when the session was restored from an explicit session checkpoint (CAC-120). */
    checkpoint_id?: string;
    /** Present when a specific branch was requested on a fresh/branch start (CAC-120). */
    branch?: string;
  }> {
    // Entitlement gate first, before any VM or provider work. Every
    // tenant below comes from the acting principal (ENC-801); no tenant
    // is read from request arguments or from daemon config.
    const principal = args.principal;
    const tenantId = principal.tenantId;
    await this.entitlementGate.assertEntitled(principal);

    let explicitCheckpointId: string | undefined;
    if (args.checkpoint_id !== undefined && args.checkpoint_id !== null) {
      if (typeof args.checkpoint_id !== "string") {
        throw new SessionCheckpointCreateError("checkpoint_restore_failed", "checkpoint_id must be a string");
      }
      const trimmed = args.checkpoint_id.trim();
      if (trimmed !== "") explicitCheckpointId = trimmed;
    }

    let requestedBranch: string | undefined;
    if (args.branch !== undefined && args.branch !== null) {
      if (typeof args.branch !== "string") {
        throw new SessionCheckpointCreateError("invalid_branch", "branch must be a string");
      }
      const trimmed = args.branch.trim();
      if (trimmed !== "") {
        if (!isValidHeadBranch(trimmed)) {
          throw new SessionCheckpointCreateError("invalid_branch", `invalid branch name: ${trimmed}`);
        }
        requestedBranch = trimmed;
      }
    }
    if (explicitCheckpointId !== undefined && requestedBranch !== undefined) {
      throw new SessionCheckpointCreateError(
        "invalid_branch",
        `branch ${requestedBranch} cannot be combined with checkpoint_id ${explicitCheckpointId}; a checkpoint restore starts on its recorded branch`,
      );
    }

    let checkpointRec: SessionCheckpointRecord | null = null;
    if (explicitCheckpointId !== undefined) {
      checkpointRec = this.store.sessionCheckpoints.get(tenantId, explicitCheckpointId);
      if (!checkpointRec) {
        throw new SessionCheckpointCreateError(
          "checkpoint_restore_failed",
          `checkpoint ${explicitCheckpointId} was not found`,
          { checkpointId: explicitCheckpointId },
        );
      }
      if (isCheckpointExpired(checkpointRec, this.clockNow())) {
        throw new SessionCheckpointCreateError(
          "checkpoint_expired",
          `checkpoint ${checkpointRec.checkpoint_id} expired at ${checkpointRec.expires_at}`,
          { checkpointId: checkpointRec.checkpoint_id, expiresAt: checkpointRec.expires_at },
        );
      }
      if (
        args.environment !== undefined &&
        checkpointRec.environment !== null &&
        args.environment !== checkpointRec.environment
      ) {
        throw new SessionCheckpointCreateError(
          "checkpoint_restore_failed",
          `checkpoint ${checkpointRec.checkpoint_id} belongs to environment ${checkpointRec.environment}, not ${args.environment}`,
          { checkpointId: checkpointRec.checkpoint_id },
        );
      }
    }

    const environment = args.environment ?? checkpointRec?.environment ?? "default";
    const project = args.project ?? "default";

    // Named environments use Clean-Room Verified Script Replay: validate the
    // published script, hash, and provider BEFORE creating any VM, provision
    // a fresh VM with the script delivered, return immediately in
    // "provisioning" status, and run the replay script asynchronously.
    let publishedScript: string | null = null;
    let publishedSha: string | null = null;
    let publishedRevision: number | null = null;
    let publishedCheckpoint: PublishedCheckpoint | null = null;
    let env = environment === "default" ? this.store.getEnvironment(tenantId, environment) : null;
    let providerName: string;
    if (environment === "default") {
      providerName = args.provider ?? env?.provider ?? this.resolveDefaultProvider();
    } else {
      const resolved = this.resolveEnvironmentReplay(environment, principal, args.provider);
      publishedScript = resolved.script;
      publishedSha = resolved.sha256;
      publishedRevision = resolved.revision;
      providerName = resolved.provider;
      publishedCheckpoint = resolved.checkpoint;
    }
    const provider = this.providers.get(providerName);
    if (!provider) throw new Error(`unknown provider: ${providerName}`);
    if (!provider.available()) throw new Error(provider.unavailableReason() ?? `provider ${providerName} unavailable`);

    if (checkpointRec !== null && (!this.spriteCheckpointEnabled || typeof provider.createSessionFromCheckpoint !== "function")) {
      throw new SessionCheckpointCreateError(
        "checkpoint_restore_failed",
        `provider ${providerName} does not support checkpoint restore`,
        { checkpointId: checkpointRec.checkpoint_id },
      );
    }

    // ENC-1080 restore candidate: kill-switch + provider capability +
    // a published checkpoint (already validated against the script by
    // publishedCheckpointFor), or creation takes today's replay path
    // untouched. Legacy snapshots carry no checkpoint.
    const restoreSource =
      checkpointRec === null ? this.restoreSourceFor(publishedCheckpoint, provider) : null;
    let restored: { startMs: number; endMs: number } | null = null;
    let restoreFallback: Omit<RestoreFallbackInfo, "at"> | null = null;

    if (environment === "default" && !env) {
      this.store.upsertEnvironment(tenantId, environment, providerName);
      env = this.store.getEnvironment(tenantId, environment);
    }

    const hasBoundRepo = Boolean((env ?? this.store.getEnvironment(tenantId, environment))?.repo);
    if (requestedBranch !== undefined && !hasBoundRepo) {
      throw new SessionCheckpointCreateError(
        "invalid_branch",
        `environment ${environment} has no bound repository for branch ${requestedBranch}`,
      );
    }

    const session_id = randomUUID();
    const bootstrapNonce = randomUUID().replace(/-/g, "").slice(0, 12);
    const bootstrapFile =
      publishedScript !== null ? makeBootstrapFile(publishedScript, bootstrapNonce) : null;
    this.notifySpend({ kind: "session", tenantId, environment, provider: providerName });
    const isAsyncBootstrap = publishedScript !== null && publishedSha !== null && bootstrapFile !== null;
    let title: string | null = null;
    return await this.withLedgerReservation({
      key: session_id, principal, provider: providerName, tenantId, compute: provider,
      create: async () => {
        const spec: SessionSpec = {
          tenant_id: tenantId,
          session_id,
          environment,
          project,
          prepareOutbox: !hasBoundRepo,
        };
        if (checkpointRec !== null) {
          const startMs = Date.now();
          try {
            const session = await provider.createSessionFromCheckpoint!(spec, {
              source_ref: checkpointRec.source_ref,
              checkpoint_id: checkpointRec.checkpoint_id,
            });
            restored = { startMs, endMs: Date.now() };
            return session;
          } catch (err) {
            const detail = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
            this.telemetry.log(
              "ERROR",
              `explicit checkpoint restore failed environment=${environment} checkpoint=${checkpointRec.checkpoint_id} error=${detail}`,
              { environment, checkpoint_ref: checkpointRec.checkpoint_id },
            );
            throw new SessionCheckpointCreateError(
              "checkpoint_restore_failed",
              `checkpoint ${checkpointRec.checkpoint_id} restore failed: ${detail}`,
              { checkpointId: checkpointRec.checkpoint_id, cause: err },
            );
          }
        }
        if (restoreSource) {
          const attempt = await this.tryRestoreCheckpoint({ provider, spec, restoreSource, environment });
          if (!attempt.fallback) {
            restored = attempt.window;
            return attempt.session;
          }
          if (attempt.restoreFallback) {
            restoreFallback = attempt.restoreFallback;
          }
        }
        return provider.createSession({
          ...spec,
          ...(bootstrapFile ? { bootstrapFiles: [bootstrapFile] } : {}),
        });
      },
      run: async (providerSession) => {
      title = this.store.registerSession({
        tenant_id: tenantId,
        session_id,
        environment,
        project,
        provider: providerName,
        provider_ref: providerSession.provider_ref,
        workdir: providerSession.channel.workdir,
        kind: "run",
        title: args.title,
      });
      if (checkpointRec?.branch && isValidHeadBranch(checkpointRec.branch)) {
        this.store.setSessionHeadBranch(tenantId, session_id, checkpointRec.branch);
      } else if (requestedBranch) {
        this.store.setSessionHeadBranch(tenantId, session_id, requestedBranch);
      }
      // Vault bootstrap: issue the session's one-time bootstrap token and
      // deliver it through the provider's file channel (see vault.ts for
      // the mechanism and its limits). Best-effort: a delivery failure
      // leaves the session fully usable, simply without vault access.
      // Sessions replaying an environment script issue at the running
      // transition instead (runSessionBootstrap): the replay writes and
      // cleans up its own temp script first, and tool calls stay refused
      // until provisioning completes, so the token lands before the
      // session can act. The return value carries the canonical path in
      // that case; delivery completes with provisioning.
      const vaultBootstrapFile = isAsyncBootstrap
        ? vaultBootstrapPath(session_id)
        : await this.issueVaultBootstrap({ tenantId, session_id, environment, provider, providerSession });
      const outbox = new Outbox(this.broker, tenantId, session_id);
      const agent = new SessionAgent(providerSession.channel, outbox, session_id, {
        keepaliveForBackground: Boolean(provider.requiresBackgroundKeepalive),
        onBackgroundProcessesUpdated: () => {
          void this.pump.drain().catch(() => undefined);
        },
        onToolFinished: this.toolFinishedHook(),
        onExecFinished: (info) => {
          if (info.ok) this.refreshObservedBranch(tenantId, session_id, providerSession.channel);
        },
      });
      const abortController = isAsyncBootstrap ? new AbortController() : undefined;
      const liveEntry: LiveSession = {
        tenantId,
        agent,
        provider,
        providerSession,
        kind: "run",
        environment,
        provisioning: isAsyncBootstrap,
        abortProvisioning: abortController,
        ledgerRequired: !this.spendLedger.skipsLedger(principal),
      };
      this.live.set(tenantId, session_id, liveEntry);
      // Synchronous (non-replay) sessions on a repo-bound environment
      // capture their settle baseline now (ENC-1013); named environments
      // capture after their async clone+replay in runSessionBootstrap.
      // The daemon ensures the session artifact outbox at every running
      // transition, sync and async alike (CAC-94); providers only
      // pre-create it where the workdir is empty before any clone.
      if (!isAsyncBootstrap) {
        if (this.store.getEnvironment(tenantId, environment)?.repo || checkpointRec?.head_commit) {
          await this.captureRepoBaseline(tenantId, session_id, providerSession.channel);
        }
        await this.ensureSessionOutbox(session_id, providerSession.channel);
      }
      agent.emitCreated({
        environment,
        project,
        provider: providerName,
        kind: "run",
        initialStatus: isAsyncBootstrap ? "provisioning" : "running",
        ...(publishedRevision !== null ? { published_script_revision: publishedRevision } : {}),
        ...(publishedSha !== null ? { published_script_sha256: publishedSha } : {}),
        ...(restoreFallback ? { restore_fallback: restoreFallback } : {}),
      });
      await agent.flushEvents();
      await this.pump.drain();

      if (isAsyncBootstrap && publishedScript !== null && publishedSha !== null && bootstrapFile && abortController) {
        liveEntry.provisioningPromise = this.runSessionBootstrap({
          sessionId: session_id,
          environment,
          live: liveEntry,
          script: publishedScript,
          expectedSha256: publishedSha,
          scriptRevision: publishedRevision!,
          bootstrapFile,
          nonce: bootstrapNonce,
          signal: abortController.signal,
          restored,
          branch: requestedBranch,
        });
        this.armHoldHeartbeat(session_id, liveEntry);
      }

      this.telemetry.counter("cac_sessions_created_total", {environment, provider: providerName});
      const outbox_guidance = buildSessionOutboxGuidance({
        environmentDescription: curatedDescription(environment),
      });
      return {
        session_id,
        environment,
        project,
        provider: providerName,
        workdir: providerSession.channel.workdir,
        status: isAsyncBootstrap ? "provisioning" : "running",
        vault_bootstrap_file: vaultBootstrapFile,
        title,
        outbox_dir: SESSION_OUTBOX_DIR,
        outbox_guidance,
        ...(checkpointRec ? { checkpoint_id: checkpointRec.checkpoint_id } : {}),
        ...(requestedBranch ? { branch: requestedBranch } : {}),
      };
      },
    });
  }

  /**
   * Issue a one-time vault bootstrap token for a new session: store its
   * digest, then write the token itself through the provider's file
   * channel to the tmpfs path inside the guest. Returns the guest path,
   * or null when delivery failed (the stored digest is dropped, so a
   * token that never arrived can never be exchanged). The token value is
   * never logged, never placed in an event, and never returned here.
   */
  private async issueVaultBootstrap(args: {
    tenantId: string;
    session_id: string;
    environment: string;
    provider: ComputeProvider;
    providerSession: ProviderSession;
  }): Promise<string | null> {
    const token = newVaultToken();
    this.store.putVaultBootstrap({
      tenant_id: args.tenantId,
      session_id: args.session_id,
      environment: args.environment,
      bootstrap_hash: hashVaultToken(token),
      expires_at: new Date(Date.now() + VAULT_BOOTSTRAP_TTL_MS).toISOString(),
    });
    try {
      const delivered = await args.provider.writeBootstrapFile(args.providerSession, {
        path: vaultBootstrapPath(args.session_id),
        content: token,
        mode: "0400",
      });
      // Remember where the file actually landed (providers may map the
      // canonical tmpfs path, e.g. local) so the exchange can shred
      // that exact file. In-memory only; after a daemon restart the
      // exchange falls back to the canonical path.
      this.vaultDeliveredPaths.set(args.tenantId, args.session_id, delivered);
      return delivered;
    } catch {
      this.store.revokeVaultCredentials(args.tenantId, args.session_id);
      return null;
    }
  }

  /**
   * Shared provisioning-success finish for replay and checkpoint
   * restore (ENC-1080): histogram, live-entry checks, hold-heartbeat
   * clear, optional repo-baseline refresh, vault issuance, the
   * running transition, and flush/drain. Callers differ only in
   * duration/stages and in whether a baseline refresh runs here
   * (replay refreshes post-script; restore captured pre-finish).
   */
  private async finishSuccessfulProvisioning(args: {
    sessionId: string;
    environment: string;
    live: LiveSession;
    scriptRevision: number;
    expectedSha256: string;
    durationMs: number;
    stages: BootstrapStageTiming[];
    refreshBaseline?: () => Promise<void>;
  }): Promise<void> {
    const { sessionId, environment, live, scriptRevision, expectedSha256, durationMs, stages, refreshBaseline } = args;
    this.telemetry.histogram("cac_provisioning_duration_ms", durationMs, {environment, outcome:"success"});
    if (this.live.get(live.tenantId, sessionId) !== live) return;
    this.clearHoldHeartbeat(live);
    if (refreshBaseline) await refreshBaseline();
    await this.ensureSessionOutbox(sessionId, live.providerSession.channel);
    await this.issueVaultBootstrap({
      tenantId: live.tenantId,
      session_id: sessionId,
      environment,
      provider: live.provider,
      providerSession: live.providerSession,
    });
    if (this.live.get(live.tenantId, sessionId) !== live) return;
    live.provisioning = false;
    live.agent.emitEvent("session.state_changed", {
      status: "running",
      environment,
      script_revision: scriptRevision,
      script_sha256: expectedSha256,
      bootstrap_duration_ms: durationMs,
      stages,
    });
    await live.agent.flushEvents();
    await this.pump.drain();
  }

  private async ensureSessionOutbox(sessionId: string, channel: ExecChannel): Promise<void> {
    try {
      const res = await channel.run(`mkdir -p ${shq(SESSION_OUTBOX_DIR)}`, { timeout_ms: 10_000 });
      if (res.exit_code !== 0) {
        const detail = redactSecrets(res.stderr.trim()).slice(0, 300);
        process.stderr.write(
          `[cac] session artifact outbox mkdir failed (session ${sessionId}): exit ${res.exit_code}${detail ? ` ${detail}` : ""}\n`,
        );
        return;
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[cac] session artifact outbox mkdir failed (session ${sessionId}): ${msg}\n`);
      return;
    }
    // CAC-95 review: clear inherited contents (a restored VM, a
    // cloned repo, or a pre-created dir can carry files that are
    // not this session's deliverables). The directory itself
    // stays; -P never descends a symlinked root. Best-effort.
    try {
      const cleared = await channel.run(`find -P ${shq(SESSION_OUTBOX_DIR)} -mindepth 1 -delete`, {
        timeout_ms: 10_000,
      });
      if (cleared.exit_code !== 0) {
        const detail = redactSecrets(cleared.stderr.trim()).slice(0, 300);
        process.stderr.write(
          `[cac] session artifact outbox clear failed (session ${sessionId}): exit ${cleared.exit_code}${detail ? ` ${detail}` : ""}\n`,
        );
      }
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[cac] session artifact outbox clear failed (session ${sessionId}): ${msg}\n`);
    }
  }

  private async runSessionBootstrap(args: {
    sessionId: string;
    environment: string;
    live: LiveSession;
    script: string;
    expectedSha256: string;
    scriptRevision: number;
    bootstrapFile: BootstrapFile;
    nonce: string;
    signal: AbortSignal;
    /** Fork-restore outcome (ENC-1080): wall-clock fork create window, or null on the replay path. */
    restored?: { startMs: number; endMs: number } | null;
    /** Optional branch to check out on a fresh/branch start (CAC-120). */
    branch?: string;
  }): Promise<void> {
    const { sessionId, environment, live, script, expectedSha256, scriptRevision, bootstrapFile, nonce, signal } = args;
    try {
      if (args.restored) {
        // Checkpoint restore (ENC-1080): the forked VM already carries
        // the cloned repo and replayed script state, so provisioning
        // only captures the repo baseline and finishes like a replay.
        // When a caller requested a specific branch on a fresh/branch
        // start, fetch and check it out before finishing.
        if (signal.aborted) {
          this.clearHoldHeartbeat(live);
          return;
        }
        let branchCheckoutError: string | null = null;
        if (args.branch) {
          const checkout = await this.checkoutBoundEnvironmentBranch(
            live.providerSession.channel,
            live.tenantId,
            environment,
            args.branch,
            signal,
          );
          if (signal.aborted) {
            this.clearHoldHeartbeat(live);
            return;
          }
          branchCheckoutError = checkout.cloneError;
        }
        if (!branchCheckoutError) {
          const boundRepo = this.store.getEnvironment(live.tenantId, environment)?.repo ?? null;
          if (boundRepo) {
            await this.captureRepoBaseline(live.tenantId, sessionId, live.providerSession.channel);
          }
          if (signal.aborted) {
            this.clearHoldHeartbeat(live);
            return;
          }
          const restoreDurationMs = Math.max(0, args.restored.endMs - args.restored.startMs);
          await this.finishSuccessfulProvisioning({
            sessionId,
            environment,
            live,
            scriptRevision,
            expectedSha256,
            durationMs: restoreDurationMs,
            stages: [{stage: "restore", start_ms: args.restored.startMs, end_ms: args.restored.endMs, duration_ms: restoreDurationMs, exit_code: 0}],
          });
          return;
        }
        this.telemetry.counter("cac_provisioning_failures_total", {environment, script_revision: String(scriptRevision), exit_code: "none", stage: "clone"});
        this.telemetry.log("ERROR", `provisioning failed environment=${environment} stage=clone exit_code=none reason=${redactSecrets(branchCheckoutError).slice(0,500)}`, {environment, stage: "clone", exit_code: "none", script_revision: String(scriptRevision)});
        live.provisioning = false;
        this.clearHoldHeartbeat(live);
        live.agent.emitEvent("session.failed", {
          error: branchCheckoutError,
          phase: "bootstrap",
          environment,
          script_revision: scriptRevision,
          script_sha256: expectedSha256,
          exit_code: null,
          duration_ms: null,
          stages: null,
        });
        await live.agent.flushEvents().catch(() => undefined);
        await this.pump.drain().catch(() => undefined);
        await this.captureSettleNow(live.tenantId, sessionId, live.providerSession.channel, {
          between: () => this.settleSession(live.tenantId, sessionId, new Date().toISOString(), "bootstrap-failure"),
        });
        await live.provider.destroySession(live.providerSession).catch(() => undefined);
        if (this.live.get(live.tenantId, sessionId) === live) this.live.delete(live.tenantId, sessionId);
        return;
      }
      // Repository-bound environments clone before the setup script
      // replays (ENC-1013), so the script builds on the repo checkout.
      // A clone failure fails the bootstrap like a script failure.
      const { repository: boundRepo, cloneError } = await this.cloneBoundEnvironmentRepo(
        live.providerSession.channel,
        live.tenantId,
        environment,
        signal,
        args.branch,
      );
      if (boundRepo && !cloneError) {
        await this.captureRepoBaseline(live.tenantId, sessionId, live.providerSession.channel);
      }
      const result = cloneError
        ? null
        : await runBootstrapScript({
            provider: live.provider,
            providerSession: live.providerSession,
            script,
            expectedSha256,
            bootstrapFile,
            nonce,
            timeoutMs: this.bootstrapTimeoutMs,
            pollIntervalMs: this.bootstrapPollIntervalMs,
            signal,
          });
      if (signal.aborted || result?.aborted) {
        this.clearHoldHeartbeat(live);
        return;
      }

      if (result?.ok) {
        // Deferred vault issuance (see createSession): the replay has
        // written and cleaned up its temp script, and the session is
        // still marked provisioning, so the token lands before any
        // tool call can run. The baseline refresh inside the finish
        // runs after provisioning commits are in, so the captured
        // diff covers session work only (ENC-1013); best-effort, the
        // pre-script baseline stands when this probe fails.
        await this.finishSuccessfulProvisioning({
          sessionId,
          environment,
          live,
          scriptRevision,
          expectedSha256,
          durationMs: result.durationMs,
          stages: result.stages,
          ...(boundRepo
            ? { refreshBaseline: () => this.captureRepoBaseline(live.tenantId, sessionId, live.providerSession.channel) }
            : {}),
        });
        return;
      }

      const reason =
        cloneError ?? result?.error ?? `environment ${environment} bootstrap exited ${result?.exitCode ?? "unknown"}`;
      {
        const stage = cloneError ? "clone" : result?.timedOut ? "timeout" : result?.aborted ? "aborted" : result ? "script" : "error";
        const exitCode = String(result?.exitCode ?? "none");
        this.telemetry.counter("cac_provisioning_failures_total", {environment, script_revision: String(scriptRevision), exit_code: exitCode, stage});
        if (result?.durationMs !== undefined && result?.durationMs !== null) this.telemetry.histogram("cac_provisioning_duration_ms", result.durationMs, {environment, outcome:"failure"});
        const tail = result?.stderrTail ? redactSecrets(result.stderrTail).slice(0,500) : "";
        this.telemetry.log("ERROR", `provisioning failed environment=${environment} stage=${stage} exit_code=${exitCode} reason=${redactSecrets(reason).slice(0,500)}${tail ? ` stderr=${tail}` : ""}`, {environment, stage, exit_code: exitCode, script_revision: String(scriptRevision)});
      }
      live.provisioning = false;
      this.clearHoldHeartbeat(live);
      live.agent.emitEvent("session.failed", {
        error: reason,
        phase: "bootstrap",
        environment,
        script_revision: scriptRevision,
        script_sha256: expectedSha256,
        exit_code: result?.exitCode ?? null,
        duration_ms: result?.durationMs ?? null,
        stages: result?.stages ?? null,
      });
      await live.agent.flushEvents().catch(() => undefined);
      await this.pump.drain().catch(() => undefined);
      // ENC-810: bootstrap failure bypasses stopSession; settle here,
      // between the settle diff and the outbox sweep (ENC-1013/CAC-95).
      await this.captureSettleNow(live.tenantId, sessionId, live.providerSession.channel, {
        between: () => this.settleSession(live.tenantId, sessionId, new Date().toISOString(), "bootstrap-failure"),
      });
      await live.provider.destroySession(live.providerSession).catch(() => undefined);
      if (this.live.get(live.tenantId, sessionId) === live) this.live.delete(live.tenantId, sessionId);
    } catch (err) {
      if (signal.aborted) return;
      const reason = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 4096);
      this.telemetry.counter("cac_provisioning_failures_total", {environment, script_revision: String(scriptRevision), exit_code: "none", stage: "error"});
      this.telemetry.log("ERROR", `provisioning failed environment=${environment} stage=error exit_code=none reason=${reason.slice(0,500)}`, {environment, stage:"error", exit_code:"none", script_revision: String(scriptRevision)});
      live.provisioning = false;
      this.clearHoldHeartbeat(live);
      live.agent.emitEvent("session.failed", {
        error: reason,
        phase: "bootstrap",
        environment,
        script_revision: scriptRevision,
        script_sha256: expectedSha256,
        exit_code: null,
        duration_ms: null,
        stages: null,
      });
      await live.agent.flushEvents().catch(() => undefined);
      await this.pump.drain().catch(() => undefined);
      // ENC-810: bootstrap failure bypasses stopSession; settle here,
      // between the settle diff and the outbox sweep (ENC-1013/CAC-95).
      await this.captureSettleNow(live.tenantId, sessionId, live.providerSession.channel, {
        between: () => this.settleSession(live.tenantId, sessionId, new Date().toISOString(), "bootstrap-failure"),
      });
      await live.provider.destroySession(live.providerSession).catch(() => undefined);
      if (this.live.get(live.tenantId, sessionId) === live) this.live.delete(live.tenantId, sessionId);
    }
  }


  private toolFinishedHook() {
    return (info: { tool: string; durationMs: number; ok: boolean }) => {
      const outcome = info.ok ? "success" : "error";
      this.telemetry.counter("cac_tool_calls_total", {tool: info.tool, outcome});
      if (info.tool === "session.exec") this.telemetry.histogram("cac_exec_duration_ms", info.durationMs, {outcome});
    };
  }

  /**
   * Probe the workdir branch once and record it on the session row
   * (CAC-107): writes a valid observed branch when it differs from
   * the stored one, clears the stored branch only on a confirmed
   * detach when opts.clearOnDetach is set, and treats an unavailable
   * probe as no change. Returns the observed branch, or null when
   * detached or unavailable. Never throws.
   */
  private async observeHeadBranch(
    tenantId: string,
    sessionId: string,
    channel: ExecChannel,
    opts?: { clearOnDetach?: boolean },
  ): Promise<string | null> {
    try {
      const state = await captureHeadBranchState(channel).catch(() => null);
      if (!state) return null;
      if ("detached" in state) {
        if (opts?.clearOnDetach) {
          const current = this.store.getSessionRecord(tenantId, sessionId)?.head_branch ?? null;
          if (current !== null) this.store.setSessionHeadBranch(tenantId, sessionId, null);
        }
        return null;
      }
      const current = this.store.getSessionRecord(tenantId, sessionId)?.head_branch ?? null;
      if (state.branch !== current) this.store.setSessionHeadBranch(tenantId, sessionId, state.branch);
      return state.branch;
    } catch {
      return null;
    }
  }

  /**
   * Best-effort observed-branch refresh for one run session (CAC-107),
   * fired after a successful exec. Probes when the session
   * environment has a bound repo (so a session whose start capture
   * found no branch self-heals once the agent creates one) or when
   * diff_base/head_branch is present; skips only when neither holds.
   * Never throws and never delays the tool result. Probes coalesce
   * per session: at most one runs at a time, execs that finish
   * during a probe set dirty, and a set dirty flag runs exactly one
   * follow-up probe before the entry clears. The settle-time probe
   * uses the same gate, so it backstops exec refreshes the same way.
   */
  private refreshObservedBranch(tenantId: string, sessionId: string, channel: ExecChannel): void {
    const key = `${tenantId}\n${sessionId}`;
    const existing = this.branchProbeState.get(key);
    if (existing) {
      existing.dirty = true;
      return;
    }
    const entry = { running: true, dirty: false };
    this.branchProbeState.set(key, entry);
    void this.runBranchRefreshLoop(tenantId, sessionId, channel, key, entry).catch(() => undefined);
  }

  private async runBranchRefreshLoop(
    tenantId: string,
    sessionId: string,
    channel: ExecChannel,
    key: string,
    entry: { running: boolean; dirty: boolean },
  ): Promise<void> {
    try {
      do {
        entry.dirty = false;
        try {
          const reg = this.store.getSessionRecord(tenantId, sessionId);
          if (!reg) break;
          const hasBoundRepo = reg.environment
            ? Boolean(this.store.getEnvironment(tenantId, reg.environment)?.repo)
            : false;
          if (hasBoundRepo || reg.diff_base || reg.head_branch) {
            await this.observeHeadBranch(tenantId, sessionId, channel, { clearOnDetach: true });
          }
        } catch {
          // Best-effort: the tool result already returned.
        }
      } while (entry.dirty);
    } finally {
      entry.running = false;
      if (this.branchProbeState.get(key) === entry) this.branchProbeState.delete(key);
    }
  }

  /** Synchronous live-session lookup. Spend authorization lives in
   * withLiveAgent and assertLiveSpend. */
  agentFor(sessionId: string, principal: Principal): SessionAgent {
    const live = this.live.get(principal.tenantId, sessionId);
    if (!live) throw new Error(`no live session ${sessionId} (unknown, or stopped)`);
    if (live.stopping) {
      throw new Error(`session ${sessionId} is stopping; wait until the stop finishes`);
    }
    if (live.provisioning) {
      throw new Error(
        `session ${sessionId} is still provisioning environment ${live.environment}; wait until status is running`,
      );
    }
    return live.agent;
  }

  /** MCP dispatch boundary: entitlement, live hold, and heartbeat,
   * then the session agent. A lost hold stops the session first. */
  async withLiveAgent(sessionId: string, principal: Principal): Promise<SessionAgent> {
    const live = await this.assertLiveSpend(sessionId, principal);
    if (live.stopping) {
      throw new Error(`session ${sessionId} is stopping; wait until the stop finishes`);
    }
    if (live.provisioning) {
      throw new Error(
        `session ${sessionId} is still provisioning environment ${live.environment}; wait until status is running`,
      );
    }
    return live.agent;
  }

  /** Entitlement, live hold, and heartbeat for any tool that keeps a VM
   * spending. A lost hold stops the session before the tool runs. */
  private async assertLiveSpend(sessionId: string, principal: Principal): Promise<LiveSession> {
    const live = this.live.get(principal.tenantId, sessionId);
    if (!live) throw new Error(`no live session ${sessionId} (unknown, or stopped)`);
    if (live.stopping) {
      throw new Error(`session ${sessionId} is stopping; wait until the stop finishes`);
    }
    if (!this.spendLedger.skipsLedger(principal)) {
      await this.entitlementGate.assertEntitled(principal);
      try {
        await this.spendLedger.assertLive(principal, sessionId, this.rateCard);
      } catch (err) {
        if (err instanceof UsageLedgerError) {
          await this.checkpointStopSession(sessionId, "ledger", principal).catch(() => undefined);
        }
        throw err;
      }
    }
    return live;
  }

  private clearHoldHeartbeat(live: LiveSession): void {
    if (live.holdHeartbeat) {
      clearInterval(live.holdHeartbeat);
      live.holdHeartbeat = undefined;
    }
  }

  /** Keep the ledger hold live while bootstrap runs with tool calls refused. */
  private armHoldHeartbeat(sessionId: string, live: LiveSession): void {
    if (!live.ledgerRequired || !this.spendLedger.configured) return;
    this.clearHoldHeartbeat(live);
    const intervalMs = Math.max(25, Math.floor(this.spendLedger.getHoldTtlMs() / 4));
    live.holdHeartbeat = setInterval(() => {
      void this.heartbeatProvisioningHold(sessionId, live);
    }, intervalMs);
    live.holdHeartbeat.unref();
  }

  private async heartbeatProvisioningHold(sessionId: string, live: LiveSession): Promise<void> {
    if (!live.ledgerRequired || !this.spendLedger.configured) return;
    if (this.live.get(live.tenantId, sessionId) !== live) {
      this.clearHoldHeartbeat(live);
      return;
    }
    if (!live.provisioning) {
      this.clearHoldHeartbeat(live);
      return;
    }
    const held = await this.spendLedger.extendHold(sessionId, this.rateCard);
    if (!held) {
      this.clearHoldHeartbeat(live);
      live.abortProvisioning?.abort();
      await this.checkpointStopSession(sessionId, "ledger", tenantPrincipal(live.tenantId)).catch(() => undefined);
    }
  }

  /** The setup tools operate on setup sessions only — enforced by session kind. */
  private async setupSessionFor(sessionId: string, principal: Principal): Promise<LiveSession> {
    const live = await this.assertLiveSpend(sessionId, principal);
    if (live.kind !== "setup") {
      throw new Error(
        `setup tools require a setup session; session ${sessionId} is a ${live.kind} session (environment setup happens only in sessions started by env.setup_start)`,
      );
    }
    return live;
  }

  /**
   * Resolve the setup session for env.publish. Works both for live setup
   * sessions and for persisted setup sessions whose environment is waiting in
   * `approved` across a daemon restart.
   */
  private resolvePublishSetupSession(sessionId: string, principal: Principal): { environment: string; sessionId: string } {
    const tenantId = principal.tenantId;
    const live = this.live.get(tenantId, sessionId);
    if (live) {
      if (live.kind !== "setup") {
        throw new Error(
          `setup tools require a setup session; session ${sessionId} is a ${live.kind} session (environment setup happens only in sessions started by env.setup_start)`,
        );
      }
      return { environment: live.environment, sessionId };
    }
    const reg = this.store.getSessionRecord(tenantId, sessionId);
    if (!reg) throw new Error(`no live session ${sessionId} (unknown, or stopped)`);
    if (reg.kind !== "setup") {
      throw new Error(
        `setup tools require a setup session; session ${sessionId} is a ${reg.kind} session (environment setup happens only in sessions started by env.setup_start)`,
      );
    }
    if (!reg.environment) throw new Error(`no live session ${sessionId} (unknown, or stopped)`);
    const envState = this.store.foldEnvironmentState(tenantId, reg.environment);
    if (!envState || envState.setup_session_id !== sessionId) {
      throw new Error(`no live session ${sessionId} (unknown, or stopped)`);
    }
    return { environment: reg.environment, sessionId };
  }

  /**
   * Emit one event onto a session, serialized per sessionId so background
   * verification, boot sweeps, and settle capture never collide on seq.
   * Carries env.* lifecycle events on setup sessions and session.*
   * events (session.diff_captured) on run sessions alike.
   */
  private emitSerializedSessionEvent(
    tenantId: string,
    sessionId: string,
    type: EventType,
    payload: Record<string, unknown>,
    notPersistedMessage?: string,
    guard?: () => boolean,
  ): Promise<SessionEvent> {
    const prev = this.sessionEventChains.get(tenantId, sessionId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      // The guard runs inside the serialized chain (CAC-96 fix
      // round): eligibility re-checked here sees every earlier
      // emit on this session fully persisted, so check-and-emit
      // stay atomic per session.
      if (guard && !guard()) throw new SessionEmitGuardRefusedError();
      let ev: SessionEvent;
      const live = this.live.get(tenantId, sessionId);
      if (live) {
        ev = live.agent.emitEvent(type, payload);
        await live.agent.flushEvents();
      } else {
        await this.pump.drain();
        ev = {
          tenant_id: tenantId,
          session_id: sessionId,
          seq: this.store.lastSeq(tenantId, sessionId) + 1,
          type,
          ts: new Date().toISOString(),
          payload,
        };
        await this.broker.publish(ev);
      }
      await this.pump.drain();
      const persisted = this.store
        .getEvents(tenantId, sessionId)
        .some((e) => e.seq === ev.seq && e.type === type);
      if (!persisted)
        throw new Error(notPersistedMessage ?? `${type} event was not persisted (broker delivery failed)`);
      return ev;
    });
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.sessionEventChains.set(tenantId, sessionId, tail);
    void tail.then(() => {
      if (this.sessionEventChains.get(tenantId, sessionId) === tail) this.sessionEventChains.delete(tenantId, sessionId);
    });
    return run;
  }

  // ---- Phase 3: environment setup flow ----

  /**
   * Start a setup session for a named environment-to-be: a naked workspace
   * (no checkpoint restored, no project tooling assumptions) whose session
   * carries the environment's env.* lifecycle events.
   *
   * Entitlement-gated like session.create (ENC-801): a setup session
   * spends provider resources under the acting principal's tenant.
   */
  async startSetupSession(args: {
    environment: string;
    provider?: string;
    /** Optional GitHub repo slug bound at creation (ENC-1013); validated and accessibility-checked for new environments. */
    repo?: unknown;
    principal: Principal;
  }): Promise<{ session_id: string; environment: string; provider: string; repo: string | null }> {
    const tenantId = args.principal.tenantId;
    await this.entitlementGate.assertEntitled(args.principal);
    const name = validateEnvironmentName(args.environment);
    const requestedRepo = normalizeRepoSlug(args.repo);
    // Curated slugs are operator-owned (ENC-806): a tenant principal gets
    // the same unknown-environment answer as any other cross-tenant miss,
    // before any registry upsert or VM spend, so tenants cannot shadow a
    // curated name. Operator principals create those slugs normally, as
    // does a tenant-kind principal whose tenantId is this.tenantId: the
    // operator signed in as themselves (Firebase / per-user MCP token)
    // owns the operator tenant and must be able to create and publish
    // the curated environments (same owner-tenant exemption as
    // curatedEnvironmentFor).
    if (this.maySeeCuratedEnvironment(name, args.principal)) {
      throw new Error(`unknown environment ${name}`);
    }
    const existingEnv = this.store.getEnvironment(tenantId, name);
    // Repository binding is set once, at creation (ENC-1013): a fresh
    // environment with a slug must pass the connected-GitHub and
    // accessibility checks before any VM spend; an existing
    // environment keeps its stored binding and a differing slug is a
    // plain validation error. Restating the stored slug is a no-op.
    const boundRepo = existingEnv?.repo ?? null;
    if (requestedRepo !== null && boundRepo !== requestedRepo) {
      if (existingEnv) {
        throw new RepoBindingValidationError(
          `environment ${name} already exists; its repository binding is set when the environment is created`,
        );
      }
      await this.mintRepoTokenForTenant(tenantId, requestedRepo);
    }
    const effectiveRepo = boundRepo ?? requestedRepo;
    if (existingEnv && args.provider && args.provider !== existingEnv.provider) {
      throw new Error(
        `environment ${name} belongs to provider ${existingEnv.provider}, not ${args.provider}`,
      );
    }
    const providerName = args.provider ?? existingEnv?.provider ?? this.resolveDefaultProvider();
    const provider = this.providers.get(providerName);
    if (!provider) throw new Error(`unknown provider: ${providerName}`);
    if (!provider.available()) throw new Error(provider.unavailableReason() ?? `provider ${providerName} unavailable`);

    if (existingEnv) {
      const envState = this.store.foldEnvironmentState(tenantId, name);
      if (
        envState &&
        (envState.status === "pending_approval" || envState.status === "approved" || envState.status === "publishing")
      ) {
        throw new Error(
          `environment ${name} is ${envState.status}; it must be published or rejected before a new setup pass starts`,
        );
      }
    }
    for (const [sid, l] of this.live.entriesForTenant(tenantId)) {
      if (l.kind === "setup" && l.environment === name) {
        throw new Error(`a setup session for environment ${name} is already live (${sid}); publish or stop it first`);
      }
    }

    const session_id = randomUUID();
    this.notifySpend({ kind: "setup", tenantId, environment: name, provider: providerName });
    return await this.withLedgerReservation({
      key: session_id, principal: args.principal, provider: providerName, tenantId, compute: provider,
      create: () => provider.createSession({
      tenant_id: tenantId,
      session_id,
      environment: name,
      project: name,
      }),
      run: async (providerSession) => {
      if (!existingEnv) {
        this.store.upsertEnvironment(tenantId, name, providerName, null, null, effectiveRepo);
      }
      this.store.registerSession({
        tenant_id: tenantId,
        session_id,
        environment: name,
        project: name,
        provider: providerName,
        provider_ref: providerSession.provider_ref,
        workdir: providerSession.channel.workdir,
        kind: "setup",
      });
      const outbox = new Outbox(this.broker, tenantId, session_id);
      const agent = new SessionAgent(providerSession.channel, outbox, session_id, {
        keepaliveForBackground: Boolean(provider.requiresBackgroundKeepalive),
        onBackgroundProcessesUpdated: () => {
          void this.pump.drain().catch(() => undefined);
        },
        onToolFinished: this.toolFinishedHook(),
      });
      this.live.set(tenantId, session_id, {
        tenantId, agent, provider, providerSession, kind: "setup", environment: name,
        ledgerRequired: !this.spendLedger.skipsLedger(args.principal),
      });
      agent.emitCreated({ environment: name, project: name, provider: providerName, kind: "setup" });
      agent.emitEvent("env.setup_started", { environment: name, provider: providerName });
      await agent.flushEvents();
      await this.pump.drain();
      // Bound repository clone (ENC-1013): into the workdir root before
      // the setup session starts working, so setup tooling and later
      // script replays build on the repo. A clone failure fails the
      // setup start below (the catch destroys the VM): a bound repo
      // that cannot clone is a broken environment build.
      const { cloneError } = await this.cloneBoundEnvironmentRepo(providerSession.channel, tenantId, name);
      if (cloneError) throw new Error(cloneError);
      return { session_id, environment: name, provider: providerName, repo: effectiveRepo };
      },
    });
  }

  /** Record/replace the setup script for the session's environment (versioned by revision). */
  async setEnvScript(
    sessionId: string,
    script: string,
    principal: Principal,
  ): Promise<{ environment: string; script_revision: number; script_sha256: string; status: string }> {
    const tenantId = principal.tenantId;
    const live = await this.setupSessionFor(sessionId, principal);
    if (typeof script !== "string" || script.trim().length === 0) throw new Error("setup script is required");
    const name = live.environment;
    assertScriptHasNoSecrets(script);
    validateSetupScriptSize(script, {
      tenantId: tenantId,
      sessionId,
      environment: name,
      provider: live.provider.name,
    });
    const envState = this.store.foldEnvironmentState(tenantId, name);
    if (this.publishingEnvs.has(tenantId, name) || envState?.status === "publishing") {
      throw new Error(
        `environment ${name} is currently publishing; wait for verification to finish before editing the setup script`,
      );
    }
    const revision = (envState?.script_revision ?? 0) + 1;
    const script_sha256 = sha256Hex(script);
    live.agent.emitEvent("env.script_updated", {
      environment: name,
      script,
      script_revision: revision,
      script_sha256,
    });
    await live.agent.flushEvents();
    await this.pump.drain();
    this.store.updateEnvironmentScript(tenantId, name, script);
    return { environment: name, script_revision: revision, script_sha256, status: "draft" };
  }

  /** Mark the environment pending_approval with the current script attached. */
  async requestEnvApproval(
    sessionId: string,
    principal: Principal,
  ): Promise<{ environment: string; status: string; script_revision: number; script_sha256: string }> {
    const tenantId = principal.tenantId;
    const live = await this.setupSessionFor(sessionId, principal);
    const name = live.environment;
    const envState = this.store.foldEnvironmentState(tenantId, name);
    if (!envState || envState.current_script === null) {
      throw new Error(`environment ${name} has no setup script yet; call env.set_script first`);
    }
    if (envState.status !== "draft") {
      throw new Error(`environment ${name} cannot request approval from status ${envState.status}`);
    }
    assertScriptHasNoSecrets(envState.current_script);
    validateSetupScriptSize(envState.current_script, {
      tenantId: tenantId,
      sessionId,
      environment: name,
      provider: live.provider.name,
    });
    const script_sha256 = sha256Hex(envState.current_script);
    live.agent.emitEvent("env.approval_requested", {
      environment: name,
      script: envState.current_script,
      script_revision: envState.script_revision,
      script_sha256,
    });
    await live.agent.flushEvents();
    await this.pump.drain();
    return {
      environment: name,
      status: "pending_approval",
      script_revision: envState.script_revision,
      script_sha256,
    };
  }

  /**
   * Publish the environment via asynchronous clean-room verification: ONLY
   * from the approved state. Validates synchronously, records
   * `env.publish_started` (moving folded status to `publishing`), starts
   * daemon-owned background verification on a fresh disposable VM, and
   * returns promptly. Verification destroys the VM in finally on every
   * outcome and emits either `env.published` or `env.publish_failed` once,
   * waking the driver through the WakeEngine.
   *
   * Owner-tenant only (ENC-806): the setup session and fold resolve
   * under the acting tenant only and never resolve the curated
   * read/run fallback, so publish stays with the environment owner.
   */
  async publishEnvironment(sessionId: string, principal: Principal): Promise<{
    environment: string;
    target_version: number;
    status: "publishing";
    provider: string;
    strategy: string;
    script_revision: number;
    script_sha256: string;
  }> {
    await this.entitlementGate.assertEntitled(principal);
    const tenantId = principal.tenantId;
    const { environment: name } = this.resolvePublishSetupSession(sessionId, principal);
    const envState = this.store.foldEnvironmentState(tenantId, name);
    if (!envState) throw new Error(`unknown environment ${name}`);
    if (this.publishingEnvs.has(tenantId, name) || envState.status === "publishing") {
      throw new Error(`environment ${name} is already publishing; wait for verification to finish`);
    }
    if (envState.status !== "approved") {
      throw new Error(
        `environment ${name} is not approved (status: ${envState.status}); publish requires dashboard approval first (env.request_approval, then Sean approves)`,
      );
    }
    if (envState.current_script === null) {
      throw new Error(`environment ${name} has no setup script to publish`);
    }
    assertScriptHasNoSecrets(envState.current_script);
    validateSetupScriptSize(envState.current_script, {
      tenantId: tenantId,
      sessionId,
      environment: name,
      provider: envState.provider,
    });
    const currentSha = sha256Hex(envState.current_script);
    if (
      envState.approved_script_revision !== envState.script_revision ||
      envState.approved_script_sha256 !== currentSha
    ) {
      throw new Error(
        `environment ${name} approved script mismatch (approved rev ${envState.approved_script_revision}, current rev ${envState.script_revision})`,
      );
    }
    const provider = this.providers.get(envState.provider);
    if (!provider) throw new Error(`unknown provider: ${envState.provider}`);
    if (!provider.available()) throw new Error(provider.unavailableReason() ?? `provider ${envState.provider} unavailable`);

    const script = envState.current_script;
    const scriptRevision = envState.script_revision;
    const targetVersion = envState.version + 1;
    const verifySessionId = randomUUID();
    const verifyNonce = randomUUID().replace(/-/g, "").slice(0, 12);
    const bootstrapFile = makeBootstrapFile(script, verifyNonce);
    const abortController = new AbortController();

    const activePublish: ActivePublish = {
      tenantId,
      environment: name,
      setupSessionId: sessionId,
      verifySessionId,
      abortController,
    };
    this.publishingEnvs.set(tenantId, name, activePublish);

    try {
      await this.emitSerializedSessionEvent(tenantId, sessionId, "env.publish_started", {
        environment: name,
        provider: envState.provider,
        target_version: targetVersion,
        script_revision: scriptRevision,
        script_sha256: currentSha,
        strategy: PUBLISH_STRATEGY,
        verify_session_id: verifySessionId,
      });
    } catch (err) {
      if (this.publishingEnvs.get(tenantId, name) === activePublish) this.publishingEnvs.delete(tenantId, name);
      throw err;
    }

    activePublish.promise = this.runPublishVerification({
      principal,
      tenantId,
      activePublish,
      name,
      setupSessionId: sessionId,
      provider,
      providerName: envState.provider,
      script,
      expectedSha256: currentSha,
      scriptRevision,
      targetVersion,
      verifySessionId,
      bootstrapFile,
      nonce: verifyNonce,
      signal: abortController.signal,
    });

    return {
      environment: name,
      target_version: targetVersion,
      status: "publishing",
      provider: envState.provider,
      strategy: PUBLISH_STRATEGY,
      script_revision: scriptRevision,
      script_sha256: currentSha,
    };
  }

  /**
   * Recapture a checkpoint for an already-published environment
   * (CAC-112): clean-room replay of the published script snapshot
   * only, then the same capturePublishCheckpoint path a publish
   * uses. No script change, no new approval (approval already binds
   * to this exact published revision), and no version bump: the
   * closing env.published carries the current version, so the fold
   * keeps version, script, revision, and sha while applying the new
   * checkpoint fields (or recording last_checkpoint_error when
   * capture fails, exactly like a checkpoint-less publish). The
   * fold's publish_started case only acts from approved, so the
   * environment reads published throughout; pollers watch
   * published_checkpoint_ref / last_checkpoint_error for completion.
   */
  async recaptureEnvironmentCheckpoint(environment: string, principal: Principal): Promise<{
    environment: string;
    target_version: number;
    status: "publishing";
    provider: string;
    strategy: string;
    script_revision: number;
    script_sha256: string;
  }> {
    await this.entitlementGate.assertEntitled(principal);
    const tenantId = principal.tenantId;
    const envState = this.store.foldEnvironmentState(tenantId, environment);
    if (!envState) throw new Error(`unknown environment ${environment}`);
    if (this.publishingEnvs.has(tenantId, environment) || envState.status === "publishing") {
      throw new Error(`environment ${environment} is already publishing; wait for verification to finish`);
    }
    if (!hasPublishedSnapshot(envState)) {
      throw new Error(
        `environment ${environment} is not published (status: ${envState.status}); checkpoint recapture replays the published script only`,
      );
    }
    if (envState.archived) {
      throw new Error(`environment ${environment} is archived; unarchive it before recapturing its checkpoint`);
    }
    if (!envState.setup_session_id) {
      throw new Error(`environment ${environment} has no setup session`);
    }
    const name = envState.name;
    const setupSessionId = envState.setup_session_id;
    const script = envState.published_script;
    const scriptRevision = envState.published_script_revision;
    const expectedSha256 = envState.published_script_sha256;
    if (sha256Hex(script) !== expectedSha256) {
      throw new Error(`environment ${name} published script sha256 mismatch`);
    }
    const providerName = envState.published_provider ?? envState.provider;
    const provider = this.providers.get(providerName);
    if (!provider) throw new Error(`unknown provider: ${providerName}`);
    if (!provider.available()) throw new Error(provider.unavailableReason() ?? `provider ${providerName} unavailable`);

    const targetVersion = envState.version;
    const verifySessionId = randomUUID();
    const verifyNonce = randomUUID().replace(/-/g, "").slice(0, 12);
    const bootstrapFile = makeBootstrapFile(script, verifyNonce);
    const abortController = new AbortController();
    const activePublish: ActivePublish = {
      tenantId,
      environment: name,
      setupSessionId,
      verifySessionId,
      abortController,
    };
    this.publishingEnvs.set(tenantId, name, activePublish);
    try {
      await this.emitSerializedSessionEvent(tenantId, setupSessionId, "env.publish_started", {
        environment: name,
        provider: providerName,
        target_version: targetVersion,
        script_revision: scriptRevision,
        script_sha256: expectedSha256,
        strategy: PUBLISH_STRATEGY,
        verify_session_id: verifySessionId,
      });
    } catch (err) {
      if (this.publishingEnvs.get(tenantId, name) === activePublish) this.publishingEnvs.delete(tenantId, name);
      throw err;
    }
    activePublish.promise = this.runPublishVerification({
      principal,
      tenantId,
      activePublish,
      name,
      setupSessionId,
      provider,
      providerName,
      script,
      expectedSha256,
      scriptRevision,
      targetVersion,
      verifySessionId,
      bootstrapFile,
      nonce: verifyNonce,
      signal: abortController.signal,
    });
    return {
      environment: name,
      target_version: targetVersion,
      status: "publishing",
      provider: providerName,
      strategy: PUBLISH_STRATEGY,
      script_revision: scriptRevision,
      script_sha256: expectedSha256,
    };
  }

  /**
   * Capture a checkpoint of the verified sprite for a publish
   * (ENC-1080/ENC-1093). The provider issues its own checkpoint id;
   * the requested id sent with the capture is a label. A capture
   * failure (provider error, or an empty/missing returned id) yields
   * a checkpoint-less result with the failure shaped below; the
   * publish proceeds and the verify sprite is destroyed by the
   * caller. When capture is not attempted (kill-switch off, or a
   * provider without checkpoint support), the result likewise names
   * the skip in checkpointError so the checkpoint-less publish reads
   * as a named state instead of a clean one (CAC-111).
   */
  private async capturePublishCheckpoint(args: {
    tenantId: string;
    name: string;
    provider: ComputeProvider;
    verifySession: ProviderSession | null;
    checkpointCapture: PublishCheckpointCapture;
    scriptRevision: number;
    expectedSha256: string;
    targetVersion: number;
  }): Promise<{
    checkpointId: string | null;
    checkpointError: Omit<EnvironmentCheckpointError, "at"> | null;
    priorCheckpoint: { ref: string; sourceRef: string } | null;
    retainVerifySprite: boolean;
  }> {
    const inactive = {
      checkpointId: null,
      checkpointError: null,
      priorCheckpoint: null,
      retainVerifySprite: false,
    };
    const { tenantId, name, provider, verifySession, checkpointCapture, scriptRevision, expectedSha256, targetVersion } = args;
    if (!verifySession) {
      return inactive;
    }
    let priorCheckpoint: { ref: string; sourceRef: string } | null = null;
    const prior = this.store.foldEnvironmentState(tenantId, name);
    if (prior?.published_checkpoint_ref && prior.published_checkpoint_source_ref) {
      priorCheckpoint = {
        ref: prior.published_checkpoint_ref,
        sourceRef: prior.published_checkpoint_source_ref,
      };
    }
    if (checkpointCapture !== "active") {
      const message =
        checkpointCapture === "disabled"
          ? "checkpoint capture skipped: checkpoint capture is turned off"
          : `checkpoint capture skipped: provider ${provider.name} cannot capture checkpoints`;
      return {
        checkpointId: null,
        checkpointError: {
          message,
          script_revision: scriptRevision,
          script_sha256: expectedSha256,
        },
        priorCheckpoint,
        retainVerifySprite: false,
      };
    }
    if (!provider.createCheckpoint) {
      return inactive;
    }
    const requestedId = `cac-r${scriptRevision}-${expectedSha256}`;
    const comment = `env=${name} rev=${scriptRevision} sha256=${expectedSha256} version=${targetVersion}`;
    try {
      const captured = await provider.createCheckpoint(verifySession.provider_ref, {
        id: requestedId,
        comment,
      });
      const capturedId =
        typeof captured.checkpoint_id === "string" ? captured.checkpoint_id.trim() : "";
      if (!capturedId) {
        throw new Error("checkpoint id missing from provider response");
      }
      return { checkpointId: capturedId, checkpointError: null, priorCheckpoint, retainVerifySprite: true };
    } catch (err) {
      // Verification passed, so the publish proceeds checkpoint-less
      // and records the capture failure (ENC-1093).
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 4096);
      const checkpointError: Omit<EnvironmentCheckpointError, "at"> = {
        message: errMsg,
        script_revision: scriptRevision,
        script_sha256: expectedSha256,
      };
      this.telemetry.log("ERROR", `env checkpoint capture failed environment=${name} error=${errMsg}`, {environment: name});
      return { checkpointId: null, checkpointError, priorCheckpoint, retainVerifySprite: false };
    }
  }

  private async runPublishVerification(args: {
    principal: Principal;
    tenantId: string;
    activePublish: ActivePublish;
    name: string;
    setupSessionId: string;
    provider: ComputeProvider;
    providerName: string;
    script: string;
    expectedSha256: string;
    scriptRevision: number;
    targetVersion: number;
    verifySessionId: string;
    bootstrapFile: BootstrapFile;
    nonce: string;
    signal: AbortSignal;
  }): Promise<void> {
    const {
      principal,
      tenantId,
      activePublish,
      name,
      setupSessionId,
      provider,
      providerName,
      script,
      expectedSha256,
      scriptRevision,
      targetVersion,
      verifySessionId,
      bootstrapFile,
      nonce,
      signal,
    } = args;

    let verifySession: ProviderSession | null = null;
    let verifyDestroyed = false;
    let outcomeEmitted = false;
    let verifyStartedAt: string | null = null;
    // Set only after a successful checkpoint capture: the source sprite is
    // retained as the checkpoint's backing VM instead of destroyed.
    let retainVerifySprite = false;
    const checkpointCapture: PublishCheckpointCapture = !this.spriteCheckpointEnabled
      ? "disabled"
      : typeof provider.createCheckpoint === "function"
        ? "active"
        : "unsupported";

    const destroyVerifySessionOnce = async (): Promise<void> => {
      if (verifySession && !verifyDestroyed && !retainVerifySprite) {
        verifyDestroyed = true;
        await provider.destroySession(verifySession).catch(() => undefined);
      }
    };

    // ENC-810: settle the verify lifetime after destroy, on either
    // outcome. No record when VM creation itself failed.
    const settleVerifyAtDestroy = (): void => {
      this.finishVerifyReservation({
        verifySessionId, verifySession, verifyStartedAt, tenantId,
        environment: name, provider: providerName, setupSessionId, targetVersion, scriptRevision,
      });
    };

    const releaseLock = (): void => {
      if (this.publishingEnvs.get(tenantId, name) === activePublish) {
        this.publishingEnvs.delete(tenantId, name);
      }
    };

    const emitFailureOnce = async (detail: {
      error: string;
      exitCode: number | null;
      durationMs: number | null;
      timedOut: boolean;
      stages?: BootstrapStageTiming[] | null;
    }): Promise<void> => {
      if (outcomeEmitted) return;
      outcomeEmitted = true;
      this.telemetry.counter("cac_env_publish_total", {environment: name, result:"failure"});
      this.telemetry.log("ERROR", `env publish failed environment=${name} error=${redactSecrets(detail.error).slice(0,500)} exit_code=${String(detail.exitCode ?? "none")}`, {environment: name, exit_code: String(detail.exitCode ?? "none")});
      if (verifyStartedAt) { const d = Date.now() - Date.parse(verifyStartedAt); if (Number.isFinite(d)) this.telemetry.histogram("cac_env_publish_duration_ms", d, {environment: name, result:"failure"}); }
      await destroyVerifySessionOnce();
      settleVerifyAtDestroy();
      releaseLock();
      await this.emitSerializedSessionEvent(tenantId, setupSessionId, "env.publish_failed", {
        environment: name,
        provider: providerName,
        script_revision: scriptRevision,
        script_sha256: expectedSha256,
        verify_session_id: verifySessionId,
        error: detail.error,
        exit_code: detail.exitCode,
        duration_ms: detail.durationMs,
        timed_out: detail.timedOut,
        stages: detail.stages ?? null,
      }).catch(() => undefined);
    };

    try {
      if (signal.aborted) {
        await emitFailureOnce({
          error: "publish verification interrupted by daemon shutdown",
          exitCode: null,
          durationMs: null,
          timedOut: false,
        });
        return;
      }

      this.notifySpend({ kind: "verify", tenantId, environment: name, provider: providerName });
      verifyStartedAt = new Date().toISOString();
      verifySession = await this.withLedgerReservation({
        key: verifySessionId, principal, provider: providerName,
        create: () => provider.createSession({
        tenant_id: tenantId,
        session_id: verifySessionId,
        environment: name,
        project: `${name}-verify`,
        purpose: checkpointCapture === "active" ? "checkpoint" : "verify",
        bootstrapFiles: [bootstrapFile],
        }),
      });
      activePublish.verifyProviderRef = verifySession.provider_ref;

      if (signal.aborted) {
        await emitFailureOnce({
          error: "publish verification interrupted by daemon shutdown",
          exitCode: null,
          durationMs: null,
          timedOut: false,
        });
        return;
      }

      // Repository-bound environments clone into the clean-room VM
      // before the script replays (ENC-1013), exactly as run sessions
      // do; a clone failure fails verification with the git error.
      const { cloneError } = await this.cloneBoundEnvironmentRepo(verifySession.channel, tenantId, name, signal);
      if (cloneError) {
        await emitFailureOnce({ error: cloneError, exitCode: null, durationMs: null, timedOut: false });
        return;
      }

      const result = await runBootstrapScript({
        provider,
        providerSession: verifySession,
        script,
        expectedSha256,
        bootstrapFile,
        nonce,
        timeoutMs: this.bootstrapTimeoutMs,
        pollIntervalMs: this.bootstrapPollIntervalMs,
        signal,
      });

      if (signal.aborted || result.aborted) {
        await emitFailureOnce({
          error: "publish verification interrupted by daemon shutdown",
          exitCode: null,
          durationMs: result.durationMs,
          timedOut: false,
          stages: result.stages,
        });
        return;
      }

      if (!result.ok) {
        const errMsg = result.error ?? `clean-room publish verification failed (exit ${result.exitCode ?? "unknown"})`;
        await emitFailureOnce({
          error: errMsg,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          timedOut: result.timedOut,
          stages: result.stages,
        });
        return;
      }

      // ENC-1080: capture a checkpoint of the verified sprite before the
      // publish outcome emits. A crash between capture and publish leaks
      // the ckpt-named source; the later orphan sweep is its backstop.
      const { checkpointId, checkpointError, priorCheckpoint, retainVerifySprite: capturedRetain } =
        await this.capturePublishCheckpoint({
          tenantId, name, provider, verifySession, checkpointCapture,
          scriptRevision, expectedSha256, targetVersion,
        });
      retainVerifySprite = capturedRetain;
      this.store.updateEnvironmentCheckpoint(tenantId, name, checkpointId);

      if (outcomeEmitted) return;
      outcomeEmitted = true;
      this.telemetry.counter("cac_env_publish_total", {environment: name, result:"success"});
      if (verifyStartedAt) { const d = Date.now() - Date.parse(verifyStartedAt); if (Number.isFinite(d)) this.telemetry.histogram("cac_env_publish_duration_ms", d, {environment: name, result:"success"}); }
      await destroyVerifySessionOnce();
      settleVerifyAtDestroy();
      releaseLock();
      await this.emitSerializedSessionEvent(tenantId, setupSessionId, "env.published", {
        environment: name,
        version: targetVersion,
        script,
        script_revision: scriptRevision,
        script_sha256: expectedSha256,
        provider: providerName,
        strategy: PUBLISH_STRATEGY,
        verification_duration_ms: result.durationMs,
        stages: result.stages,
        verify_session_id: verifySessionId,
        ...(checkpointId !== null && verifySession
          ? {
              checkpoint_ref: checkpointId,
              checkpoint_source_ref: verifySession.provider_ref,
              checkpoint_sha256: expectedSha256,
              checkpoint_revision: scriptRevision,
            }
          : {}),
        ...(checkpointError !== null ? { checkpoint_error: checkpointError } : {}),
      }).catch(() => undefined);

      // Reap the superseded checkpoint after the publish settles. Failures
      // here never fail the published publish; the orphan sweep backstops.
      if (priorCheckpoint && priorCheckpoint.ref !== checkpointId) {
        try {
          if (provider.destroyByRef) {
            await provider.destroyByRef(priorCheckpoint.sourceRef);
          } else {
            throw new Error("provider cannot delete sprites by ref");
          }
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
          this.telemetry.log("ERROR", `env checkpoint reap delete failed environment=${name} error=${msg}`, {environment: name});
        }
        await this.emitSerializedSessionEvent(tenantId, setupSessionId, "env.checkpoint_reaped", {
          environment: name,
          checkpoint_ref: priorCheckpoint.ref,
          checkpoint_source_ref: priorCheckpoint.sourceRef,
          reason: "superseded",
        }).catch((err: unknown) => {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500);
          this.telemetry.log("ERROR", `env checkpoint reap emit failed environment=${name} error=${msg}`, {environment: name});
        });
      }
    } catch (err) {
      const errMsg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 4096);
      await emitFailureOnce({
        error: errMsg,
        exitCode: null,
        durationMs: null,
        timedOut: false,
      });
    } finally {
      await destroyVerifySessionOnce();
      releaseLock();
    }
  }

  /**
   * Reap retained checkpoint source sprites that no environment fold
   * references (crash after capture, before publish, leaks one of the
   * org's free-plan sprites; a reap failure leaks the same
   * way). Referenced means some tenant's folded
   * `published_checkpoint_source_ref` names the sprite exactly. Folds
   * carry the exact stored source_ref string and tenant re-key leaves
   * event payloads unchanged, so this matching survives a re-key even
   * though the tenant segment embedded in the sprite name is stale.
   * Deleting a source sprite destroys its checkpoints with it, so no
   * per-checkpoint delete is needed. Failures log and never block boot.
   */
  /** Thin delegate: sweep core lives in SpriteReconciler (sprite-reconciler.ts). */
  async sweepOrphanedCheckpointSources(): Promise<{ reapedCheckpointSources: number }> {
    let reapedCheckpointSources = 0;
    try {
      for (const provider of this.providers.values()) {
        if (!provider.available() || !provider.listCheckpointVms || !provider.destroyByRef) continue;
        const listCheckpointVms = provider.listCheckpointVms.bind(provider);
        const destroyByRef = provider.destroyByRef.bind(provider);
        const result = await sweepCheckpointSources({
          providerName: provider.name,
          listCheckpointVms,
          destroyByRef,
          referencedSourceRefs: () => this.store.listPublishedCheckpointSourceRefs(this.bootTenants()),
          publishActive: () => this.hasActivePublish(),
        });
        reapedCheckpointSources += result.reapedCheckpointSources;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] boot sweep: checkpoint source sweep failed: ${msg}\n`);
    }
    return { reapedCheckpointSources };
  }

  /**
   * Reap any verification VMs orphaned by a previous daemon crash/restart
   * mid-publish, and fail any environment stuck in `publishing` without an
   * active in-memory publish task so it returns to `approved` for retry.
   */
  async sweepOrphanedPublishes(): Promise<{ reapedVms: number; failedEnvs: string[] }> {
    await this.sweepOrphanedCheckpointSources();
    const activeRefs = new Set<string>();
    for (const pub of this.publishingEnvs.values()) {
      if (pub.verifyProviderRef) activeRefs.add(pub.verifyProviderRef);
    }

    // Boot sweep covers the owner tenant plus every tenant with rows in
    // the store (discovered from the store, never configured per tenant).
    // Tenancy proof is provider-specific: exact tenant metadata where the
    // provider supports metadata, daemon-recorded verify sessions where it
    // does not, a tenant-scoped path locally. The reap stays per tenant.
    const tenants = this.bootTenants();
    // ENC-1121: verify session ids the daemon persisted per tenant: the
    // stuck-publishing fold (`env.publish_started` records the id before
    // the VM is created) plus settled verify metering records (covers a
    // teardown destroy that failed). Every tenant's set is built up
    // front: each sweep receives its own tenant's set as the listing
    // proof and every other tenant's set so a name-join provider can
    // stay silent on a sprite recorded under a tenant that shares this
    // tenant's legacy segment. Providers with tenant metadata ignore
    // both sets.
    const recordedByTenant = new Map<string, Set<string>>();
    for (const tenantId of tenants) {
      const recordedVerifySessionIds = new Set<string>();
      for (const envState of this.store.listEnvironmentStates(tenantId)) {
        if (envState.publishing?.verify_session_id) {
          recordedVerifySessionIds.add(envState.publishing.verify_session_id);
        }
      }
      for (const rec of this.store.listMeteringRecords(tenantId)) {
        if (rec.kind === "verify") recordedVerifySessionIds.add(rec.sessionId);
      }
      recordedByTenant.set(tenantId, recordedVerifySessionIds);
    }
    let reapedVms = 0;
    for (const tenantId of tenants) {
      const recordedVerifySessionIds = recordedByTenant.get(tenantId) ?? new Set<string>();
      const otherTenantsRecordedVerifySessionIds = new Map<string, ReadonlySet<string>>();
      for (const [otherTenantId, otherSessionIds] of recordedByTenant) {
        if (otherTenantId !== tenantId) otherTenantsRecordedVerifySessionIds.set(otherTenantId, otherSessionIds);
      }
      for (const provider of this.providers.values()) {
        if (!provider.available() || !provider.listVerificationVms || !provider.destroyByRef) continue;
        let vms;
        try {
          vms = await provider.listVerificationVms(
            tenantId,
            recordedVerifySessionIds,
            otherTenantsRecordedVerifySessionIds,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("HTTP 404")) {
            process.stderr.write(`[cac] boot sweep: failed to list ${provider.name} verification VMs: ${msg}\n`);
          }
          continue;
        }
        reapedVms += await reapListedVms({
          providerName: provider.name,
          vms,
          destroyByRef: (ref) => provider.destroyByRef!(ref),
          label: "verification VM",
          shouldSkip: (vm) => activeRefs.has(vm.provider_ref),
        });
      }
    }

    const failedEnvs: string[] = [];
    for (const tenantId of tenants) {
      for (const envState of this.store.listEnvironmentStates(tenantId)) {
        if (envState.status !== "publishing") continue;
        if (this.publishingEnvs.has(tenantId, envState.name)) continue;
        if (!envState.setup_session_id) continue;
        try {
          const failedEv = await this.emitSerializedSessionEvent(tenantId, envState.setup_session_id, "env.publish_failed", {
            environment: envState.name,
            provider: envState.publishing?.provider ?? envState.provider,
            script_revision:
              envState.publishing?.script_revision ?? envState.approved_script_revision ?? envState.script_revision,
            script_sha256:
              envState.publishing?.script_sha256 ?? envState.approved_script_sha256 ?? envState.script_sha256,
            verify_session_id: envState.publishing?.verify_session_id ?? null,
            error: "publish verification interrupted by daemon restart",
            exit_code: null,
            duration_ms: null,
            timed_out: false,
            orphaned_on_boot: true,
          });
          // ENC-810 (D7): settle the orphaned verify run. startedAt is
          // the publish_started ts the fold carries at this call site
          // (falling back to stoppedAt); stoppedAt is the ts of the
          // publish_failed event just emitted. Skipped when the
          // interrupted publish never recorded a verify session id.
          if (envState.publishing?.verify_session_id) {
            this.settleVerify({
              tenantId,
              environment: envState.name,
              provider: envState.publishing.provider ?? envState.provider,
              startedAt: envState.publishing.started_at ?? failedEv.ts,
              stoppedAt: failedEv.ts,
              source: "boot-sweep",
              attribution: {
                setupSessionId: envState.setup_session_id,
                verifySessionId: envState.publishing.verify_session_id,
                targetVersion: envState.publishing.target_version,
                scriptRevision: envState.publishing.script_revision,
              },
            });
          }
          failedEnvs.push(envState.name);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[cac] boot sweep: failed to fail stuck publish for ${envState.name}: ${msg}\n`);
        }
      }
    }

    return { reapedVms, failedEnvs };
  }

  /** Provider refs that must never be reaped: in-memory live sessions plus active publishes. */
  private spriteLiveRefs(): Set<string> {
    const refs = new Set<string>();
    for (const live of this.live.values()) {
      if (live.provider.name === SPRITES_PROVIDER_NAME) refs.add(live.providerSession.provider_ref);
    }
    for (const pub of this.publishingEnvs.values()) {
      if (pub.verifyProviderRef) refs.add(pub.verifyProviderRef);
    }
    // Option A (CAC-118/CAC-119): protect parked source sprites holding
    // unexpired session checkpoints from ENC-809 orphan reaping.
    for (const ref of this.store.sessionCheckpoints.listActiveSourceRefs(this.clockNow())) {
      refs.add(ref);
    }
    return refs;
  }

  /** One sprite-orphan reconciliation tick (ENC-809; zombie sweep ENC-999; idle/expiry CAC-119). */
  async reconcileSpritesOnce(): Promise<ReconcileResult> {
    return this.spriteReconciler.reconcileOnce();
  }


  /**
   * Append Sean's approval decision for an environment (dashboard
   * Approve/Reject buttons — the dashboard's second permitted input). Each
   * call appends exactly one env.approved / env.rejected event to the
   * environment's setup-session log, through the same broker pipeline as
   * everything else, and is verified persisted before returning. Approval
   * binds to the exact script_revision and script_sha256 displayed in the UI;
   * a mismatch rejects with EnvDecisionConflictError (HTTP 409).
   */
  async appendEnvDecision(
    name: string,
    decision: "approved" | "rejected",
    expected: { script_revision?: number; script_sha256?: string } | undefined,
    principal: Principal,
  ): Promise<SessionEvent> {
    // Decisions are owner-tenant only (ENC-806): fold the acting tenant
    // only and never resolve the curated read/run fallback here.
    const tenantId = principal.tenantId;
    const envState = this.store.foldEnvironmentState(tenantId, name);
    if (!envState) throw new Error(`unknown environment ${name}`);

    let decisionRev: number | null = envState.pending_script_revision;
    let decisionSha: string | null = envState.pending_script_sha256;

    if (decision === "approved") {
      if (
        !expected ||
        typeof expected.script_revision !== "number" ||
        !Number.isInteger(expected.script_revision) ||
        expected.script_revision < 1 ||
        typeof expected.script_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(expected.script_sha256)
      ) {
        throw new EnvDecisionValidationError("approve requires script_revision and script_sha256");
      }
      if (envState.status !== "pending_approval") {
        if (
          envState.script_revision !== expected.script_revision ||
          envState.script_sha256 !== expected.script_sha256
        ) {
          throw new EnvDecisionConflictError(
            `pending script for ${name} changed (expected rev ${expected.script_revision}, current rev ${envState.script_revision}); reload and review the latest script`,
          );
        }
        throw new Error(`environment ${name} is not pending approval (status: ${envState.status})`);
      }
      if (
        envState.pending_script_revision !== expected.script_revision ||
        envState.pending_script_sha256 !== expected.script_sha256 ||
        envState.current_script === null ||
        sha256Hex(envState.current_script) !== expected.script_sha256
      ) {
        throw new EnvDecisionConflictError(
          `pending script for ${name} changed since it was displayed; reload and review the latest script`,
        );
      }
      decisionRev = expected.script_revision;
      decisionSha = expected.script_sha256;
    } else {
      if (envState.status !== "pending_approval") {
        if (
          expected?.script_revision !== undefined &&
          (envState.script_revision !== expected.script_revision ||
            (expected.script_sha256 !== undefined && envState.script_sha256 !== expected.script_sha256))
        ) {
          throw new EnvDecisionConflictError(
            `pending script for ${name} changed since it was displayed; reload and review the latest script`,
          );
        }
        throw new Error(`environment ${name} is not pending approval (status: ${envState.status})`);
      }
      if (
        (expected?.script_revision !== undefined &&
          expected.script_revision !== envState.pending_script_revision) ||
        (expected?.script_sha256 !== undefined && expected.script_sha256 !== envState.pending_script_sha256)
      ) {
        throw new EnvDecisionConflictError(
          `pending script for ${name} changed since it was displayed; reload and review the latest script`,
        );
      }
    }

    const setupSessionId = envState.setup_session_id;
    if (!setupSessionId) throw new Error(`environment ${name} has no setup session to carry the decision event`);
    const type = decision === "approved" ? ("env.approved" as const) : ("env.rejected" as const);
    const payload: Record<string, unknown> = {
      environment: name,
      source: "dashboard",
      ...(decisionRev !== null ? { script_revision: decisionRev } : {}),
      ...(decisionSha !== null ? { script_sha256: decisionSha } : {}),
    };
    return this.emitSerializedSessionEvent(
      tenantId,
      setupSessionId,
      type,
      payload,
      "approval decision was not persisted (broker delivery failed)",
    );
  }

  /**
   * Fill the curated description (CAC-94) at the daemon state-read
   * boundary: the fold seeds `description: null` for own environments,
   * so an operator-owned curated slug would read null here while the
   * tenant projection carries the curated text. Enriching once here
   * keeps MCP, the dashboard, and every other reader on one value.
   */
  private withCuratedDescription(state: EnvironmentState): EnvironmentState {
    if (state.description == null && isCuratedEnvironmentSlug(state.name)) {
      state.description = curatedDescription(state.name) ?? null;
    }
    return state;
  }

  getEnvironmentState(name: string, principal: Principal): EnvironmentState | null {
    const tenantId = principal.tenantId;
    const state = this.store.foldEnvironmentState(tenantId, name);
    // The available-name catalog: the operator sees the env-sourced
    // catalog; a tenant sees their own Secret Manager names from the
    // short-TTL cache (cold cache reads empty and refreshes in the
    // background, ENC-807).
    if (state) {
      state.vault_secret_names = this.vaultSecretNamesFor(principal);
      return this.withCuratedDescription(state);
    }
    // No own environment of this name: a tenant principal may still read
    // a published curated environment (ENC-806). Anything else is null,
    // and the dashboard answers its standard unknown-environment 404.
    return this.curatedEnvironmentFor(name, principal);
  }

  listEnvironmentStates(principal: Principal): EnvironmentState[] {
    const tenantId = principal.tenantId;
    const names = this.vaultSecretNamesFor(principal);
    const own = this.store.listEnvironmentStates(tenantId).map((s) => {
      s.vault_secret_names = names;
      return this.withCuratedDescription(s);
    });
    if (!isTenantAccount(principal)) return own;
    // Curated views follow own states, deduped by name: a slug the
    // tenant has under their own tenant stays their own entry only.
    const seen = new Set(own.map((s) => s.name));
    const out = [...own];
    for (const { slug } of CURATED_ENVIRONMENTS) {
      if (seen.has(slug)) continue;
      const view = this.curatedEnvironmentFor(slug, principal);
      if (view) {
        out.push(view);
        seen.add(slug);
      }
    }
    return out;
  }

  // ---- vault (GitHub App auth plan, 2026-12-06) ----

  /** Names of the vault secrets present on the daemon (CAC_VAULT_ prefix). Names only; the catalog is operator-global (ENC-804). */
  listVaultSecretNames(): string[] {
    return listVaultSecretNames(this.vaultEnv);
  }

  /**
   * Whether vault catalog/binding reads the daemon's env-sourced
   * values instead of tenant Secret Manager. Break-glass principals and
   * principals acting on the operator tenant match; every other tenant
   * (including non-owner dashboard operators) uses Secret Manager.
   */
  private isEnvSourcedVaultPrincipal(principal: Principal): boolean {
    return isOwnerBreakglass(principal) || principal.tenantId === this.tenantId;
  }

  /**
   * Env-sourced catalog for the operator tenant. Tenant-kind
   * principals on that tenant see the app-key name only once an
   * installation is registered (F2); break-glass and dashboard
   * operator kinds keep the verbatim env catalog.
   */
  private operatorEnvCatalogFor(principal: Principal): string[] {
    const names = this.listVaultSecretNames();
    if (isTenantPrincipal(principal) && principal.tenantId === this.tenantId && !this.store.getGitHubInstallation(principal.tenantId)) {
      return names.filter((n) => n !== GITHUB_APP_KEY_SECRET);
    }
    return names;
  }

  /**
   * Vault-name catalog for one principal (ENC-807). Break-glass
   * principals (and principals acting on the operator tenant) read the
   * env-sourced catalog. Other tenants read their Secret Manager names
   * through a 60s per-tenant cache; unconfigured reads empty.
   */
  async listVaultSecretNamesFor(principal: Principal): Promise<string[]> {
    if (this.isEnvSourcedVaultPrincipal(principal)) {
      return this.operatorEnvCatalogFor(principal);
    }
    const smNames = this.secretManager ? await this.refreshVaultCatalog(principal.tenantId) : [];
    return this.tenantVaultCatalogNames(principal.tenantId, smNames);
  }

  /** Synchronous catalog read for env payloads: serve the cache, refresh in the background. */
  private vaultSecretNamesFor(principal: Principal): string[] {
    if (this.isEnvSourcedVaultPrincipal(principal)) {
      return this.operatorEnvCatalogFor(principal);
    }
    let smNames: string[] = [];
    if (this.secretManager) {
      const cached = this.vaultCatalogCache.get(principal.tenantId);
      if (!cached || cached.expiresAt <= Date.now()) {
        void this.refreshVaultCatalog(principal.tenantId).catch(() => undefined);
        smNames = cached?.names ?? [];
      } else {
        smNames = cached.names;
      }
    }
    return this.tenantVaultCatalogNames(principal.tenantId, smNames);
  }

  /**
   * Tenant catalog merge for the GitHub app key name (ENC-808): the
   * name appears iff the tenant has a registered installation. Any
   * Secret Manager entry under that name is ignored (never listed,
   * bound, or decrypted as a tenant secret; minting owns the name).
   */
  private tenantVaultCatalogNames(tenantId: string, smNames: string[]): string[] {
    const names = smNames.filter((name) => name !== GITHUB_APP_KEY_SECRET && name !== GITHUB_OAUTH_TOKENS_SECRET);
    if (this.store.getGitHubInstallation(tenantId)) names.push(GITHUB_APP_KEY_SECRET);
    return names.sort();
  }

  private refreshVaultCatalog(tenantId: string): Promise<string[]> {
    const cached = this.vaultCatalogCache.get(tenantId);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.names);
    const inflight = this.vaultCatalogInflight.get(tenantId);
    if (inflight) return inflight;
    const sm = this.secretManager;
    if (!sm) return Promise.resolve([]);
    const promise = sm
      .listTenantSecretNames(tenantId)
      .then((names) => {
        this.vaultCatalogCache.set(tenantId, { names, expiresAt: Date.now() + VAULT_CATALOG_TTL_MS });
        return names;
      })
      .catch((err) => {
        const stale = this.vaultCatalogCache.get(tenantId);
        if (stale) return stale.names;
        throw err;
      })
      .finally(() => {
        this.vaultCatalogInflight.delete(tenantId);
      });
    this.vaultCatalogInflight.set(tenantId, promise);
    return promise;
  }

  /**
   * Store one unlocked tenant DEK in memory (ENC-807). Tenant and
   * dashboard operator principals (ENC-1127); break-glass stays
   * rejected. The buffer is copied and never retained by reference, and
   * any replaced or expired entry is zeroized.
   */
  putVaultDek(principal: Principal, dek: Buffer): { expiresAt: number } {
    const tenantId = assertTenantAccountForVault(principal, VAULT_UNLOCK_TENANT_ONLY);
    if (!Buffer.isBuffer(dek) || dek.length !== 32) {
      throw new VaultValidationError("vault key must be 32 bytes");
    }
    this.evictExpiredVaultDeks();
    const previous = this.vaultDeks.get(tenantId);
    if (previous) previous.dek.fill(0);
    const expiresAt = Date.now() + this.vaultDekTtlMs;
    this.vaultDeks.set(tenantId, { dek: Buffer.from(dek), expiresAt });
    return { expiresAt };
  }

  private evictExpiredVaultDeks(): void {
    const now = Date.now();
    for (const [tenantId, entry] of this.vaultDeks) {
      if (entry.expiresAt <= now) {
        entry.dek.fill(0);
        this.vaultDeks.delete(tenantId);
      }
    }
  }

  private getVaultDek(tenantId: string): Buffer | undefined {
    const entry = this.vaultDeks.get(tenantId);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      entry.dek.fill(0);
      this.vaultDeks.delete(tenantId);
      return undefined;
    }
    return entry.dek;
  }

  /**
   * Upload one tenant ciphertext to Secret Manager (ENC-807). Tenant
   * and dashboard operator principals (ENC-1127): break-glass values
   * stay env-sourced. The alias is recorded in the secret labels and
   * defaults to the vault name itself, so it must match the alias the
   * encrypting client used. No event carries ciphertext, key, or
   * plaintext material.
   */
  async putTenantSecretCiphertext(
    principal: Principal,
    name: string,
    alias: string | undefined,
    bytes: Buffer,
  ): Promise<void> {
    const tenantId = assertTenantAccountForVault(principal, VAULT_CIPHERTEXT_TENANT_ONLY);
    if (!isVaultSecretName(name)) {
      throw new VaultValidationError(
        `invalid vault secret name: ${String(name)} (vault names carry the CAC_VAULT_ prefix, uppercase letters, digits, underscores)`,
      );
    }
    const effectiveAlias = alias ?? name;
    if (typeof effectiveAlias !== "string" || effectiveAlias === "" || effectiveAlias.length > 128) {
      throw new VaultValidationError("invalid vault secret alias");
    }
    // An explicitly provided alias is round-tripped through a GCP
    // label at pull time, so it must survive that encoding exactly;
    // otherwise the uploaded ciphertext could never decrypt. The
    // omitted-alias default (the vault name) is unchanged: pull
    // already tries the vault name as a candidate.
    if (alias !== undefined && !isLabelSafeAlias(alias)) {
      throw new VaultValidationError(
        "vault secret alias must use lowercase letters, digits, '-' or '_' (max 63 characters)",
      );
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_TENANT_CIPHERTEXT_BYTES) {
      throw new VaultValidationError("vault ciphertext size out of range");
    }
    if (!this.secretManager) {
      throw new VaultValidationError("secret store is not configured");
    }
    await this.secretManager.putCiphertext(tenantId, name, effectiveAlias, bytes);
    this.vaultCatalogCache.delete(tenantId);
  }

  /**
   * Binding availability check (kind x tenant truth table):
   * - tenant (any tenant) + app key: requires registered installation (ENC-808, ENC-1087 F2)
   * - operator (non-owner) + app key: requires registered installation
   * - operator (owner) or break-glass + app key: env-sourced presence check (F2 kept)
   * - env-sourced (break-glass or owner tenant) + other name: vaultEnv presence check
   * - non-owner tenant/operator + other name: Secret Manager exists check
   */
  private async assertVaultBindingAvailable(principal: Principal, secretName: string): Promise<void> {
    const tenantId = principal.tenantId;
    const envSourced = this.isEnvSourcedVaultPrincipal(principal);
    if (secretName === GITHUB_APP_KEY_SECRET && (isTenantPrincipal(principal) || !envSourced)) {
      if (!this.store.getGitHubInstallation(tenantId)) {
        throw new VaultValidationError("no github app installation is registered for this tenant");
      }
      return;
    }
    if (envSourced) {
      const value = this.vaultEnv[secretName];
      if (typeof value !== "string" || value === "") {
        throw new VaultValidationError(`secret ${secretName} is not set on the daemon; set it first, then bind it`);
      }
      return;
    }
    if (!this.secretManager) {
      throw new VaultValidationError("secret store is not configured");
    }
    let exists: boolean;
    try {
      exists = await this.secretManager.exists(tenantId, secretName);
    } catch {
      throw new VaultValidationError("secret store unavailable");
    }
    if (!exists) {
      throw new VaultValidationError(`secret ${secretName} is not set for this tenant; upload it first, then bind it`);
    }
  }

  /**
   * Bind a vault secret name to an environment, or remove the binding
   * (dashboard scoping input). Appends exactly one env.secret_bound /
   * env.secret_unbound event to the environment's setup-session log,
   * verified persisted. The payload carries the name only. Binding
   * requires the secret to be set on the daemon: a binding for a name
   * with no value could never be pulled, so it is rejected here.
   * Re-applying the current state is a no-op and appends nothing.
   */
  async setVaultBinding(
    environment: string,
    secretName: string,
    bound: boolean,
    principal: Principal,
  ): Promise<{ environment: string; secret_name: string; bound: boolean; changed: boolean }> {
    const tenantId = principal.tenantId;
    const envState = this.store.foldEnvironmentState(tenantId, environment);
    if (!envState) throw new Error(`unknown environment ${environment}`);
    if (!isVaultSecretName(secretName)) {
      throw new VaultValidationError(
        `invalid vault secret name: ${String(secretName)} (vault names carry the CAC_VAULT_ prefix, uppercase letters, digits, underscores)`,
      );
    }
    if (bound) {
      await this.assertVaultBindingAvailable(principal, secretName);
    }
    const already = envState.vault_secrets.includes(secretName);
    if (already === bound) {
      return { environment, secret_name: secretName, bound, changed: false };
    }
    const setupSessionId = envState.setup_session_id;
    if (!setupSessionId) {
      throw new Error(`environment ${environment} has no setup session to carry the binding event`);
    }
    const type = bound ? ("env.secret_bound" as const) : ("env.secret_unbound" as const);
    await this.appendEnvCarrierEvent(tenantId, setupSessionId, type, {
      environment,
      secret_name: secretName,
      source: "dashboard",
    });
    return { environment, secret_name: secretName, bound, changed: true };
  }

  /**
   * Append one env.* event through the environment's setup-session log
   * via emitSerializedSessionEvent (serialized per setup session, verified
   * persisted before returning).
   */
  private appendEnvCarrierEvent(
    tenantId: string,
    setupSessionId: string,
    type: EventType,
    payload: Record<string, unknown>,
  ): Promise<SessionEvent> {
    return this.emitSerializedSessionEvent(
      tenantId,
      setupSessionId,
      type,
      payload,
      "environment event was not persisted (broker delivery failed)",
    );
  }

  /**
   * Exchange a session's one-time bootstrap token for its session
   * credential. The bootstrap digest is consumed by the exchange, so a
   * second presentation always fails. On success the daemon shreds the
   * bootstrap file inside the guest on a best-effort basis (a direct
   * provider-channel call carrying the file path only; the token never
   * appears in it). The credential is returned exactly once, here.
   */
  async exchangeVaultBootstrap(
    sessionId: string,
    bootstrapToken: string,
    principal: Principal,
  ): Promise<{ session_id: string; environment: string; credential: string }> {
    return this.exchangeVaultBootstrapForTenant(principal.tenantId, sessionId, bootstrapToken);
  }

  /**
   * HTTP vault exchange entry: the session bootstrap token is the
   * credential and its store row carries the tenant, so the tenant is
   * resolved from the row and the exchange then runs tenant-scoped
   * exactly as the principal form. Unknown tokens fail identically.
   */
  async exchangeVaultBootstrapByToken(
    sessionId: string,
    bootstrapToken: string,
  ): Promise<{ session_id: string; environment: string; credential: string }> {
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new VaultValidationError("session_id is required");
    }
    if (typeof bootstrapToken !== "string" || bootstrapToken === "") {
      throw new VaultValidationError("bootstrap token is required");
    }
    const tenantId = this.store.findVaultBootstrapTenant(sessionId, hashVaultToken(bootstrapToken));
    if (!tenantId) {
      throw new VaultAuthError("bootstrap token is invalid, expired, or already exchanged");
    }
    return this.exchangeVaultBootstrapForTenant(tenantId, sessionId, bootstrapToken);
  }

  private async exchangeVaultBootstrapForTenant(
    tenantId: string,
    sessionId: string,
    bootstrapToken: string,
  ): Promise<{ session_id: string; environment: string; credential: string }> {
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new VaultValidationError("session_id is required");
    }
    if (typeof bootstrapToken !== "string" || bootstrapToken === "") {
      throw new VaultValidationError("bootstrap token is required");
    }
    const credential = newVaultToken();
    const exchanged = this.store.exchangeVaultBootstrap(
      tenantId,
      sessionId,
      hashVaultToken(bootstrapToken),
      hashVaultToken(credential),
    );
    if (!exchanged) {
      throw new VaultAuthError("bootstrap token is invalid, expired, or already exchanged");
    }
    const record = this.store.getSessionRecord(tenantId, sessionId);
    const live = this.live.get(tenantId, sessionId);
    const deliveredPath = this.vaultDeliveredPaths.get(tenantId, sessionId) ?? vaultBootstrapPath(sessionId);
    this.vaultDeliveredPaths.delete(tenantId, sessionId);
    if (live) {
      await live.providerSession.channel
        .run(`rm -f -- ${deliveredPath}`)
        .catch(() => undefined);
    }
    return {
      session_id: sessionId,
      environment: exchanged.environment ?? record?.environment ?? "default",
      credential,
    };
  }

  /**
   * Serve one pull: resolve the session credential, read the bindings
   * folded for the session's environment, and return the scoped values.
   * The GitHub app key is never returned: when it is bound, the daemon
   * mints a repository-scoped installation token and returns that
   * instead. Values are read from the daemon's environment at pull time
   * and are never logged or persisted by this path.
   */
  async pullVaultSecrets(credential: string, principal: Principal): Promise<VaultPullResult> {
    return this.pullVaultSecretsForTenant(principal.tenantId, credential);
  }

  /**
   * HTTP vault pull entry: the session credential is the credential and
   * its store row carries the tenant, so the tenant is resolved from the
   * row and the pull then runs tenant-scoped exactly as the principal
   * form. Unknown credentials fail identically.
   */
  async pullVaultSecretsByCredential(credential: string): Promise<VaultPullResult> {
    if (typeof credential !== "string" || credential === "") {
      throw new VaultAuthError("session credential is required");
    }
    const tenantId = this.store.getVaultCredentialTenant(hashVaultToken(credential));
    if (!tenantId) throw new VaultAuthError("session credential is invalid or revoked");
    return this.pullVaultSecretsForTenant(tenantId, credential);
  }

  private async pullVaultSecretsForTenant(tenantId: string, credential: string): Promise<VaultPullResult> {
    if (typeof credential !== "string" || credential === "") {
      throw new VaultAuthError("session credential is required");
    }
    const resolved = this.store.getVaultCredential(tenantId, hashVaultToken(credential));
    if (!resolved) throw new VaultAuthError("session credential is invalid or revoked");
    const record = this.store.getSessionRecord(tenantId, resolved.session_id);
    if (!record) throw new VaultAuthError("session credential is invalid or revoked");
    const environment = record.environment ?? "default";
    // Session-tenant keying (ENC-806): bindings fold under the running
    // session's tenant only, never the environment owner's, so a tenant
    // session replaying a curated environment cannot pull operator-bound
    // secrets through the operator fold.
    const envState = this.store.foldEnvironmentState(tenantId, environment);
    const bound = envState?.vault_secrets ?? [];

    const result: VaultPullResult = {
      session_id: resolved.session_id,
      environment,
      secrets: {},
      github_installation_token: null,
      unavailable: [],
    };
    // Operator-tenant sessions keep env-sourced delivery verbatim,
    // including GitHub minting. Other tenant sessions decrypt their
    // own Secret Manager ciphertext in memory at pull time (ENC-807):
    // the DEK lives only in daemon memory after unlock, and plaintext
    // appears only in this response object. The GitHub app key is the
    // ENC-808 exception for every tenant: it mints ahead of the
    // Secret Manager and DEK checks below (keyed by this session's
    // own tenant), so tenant minting never requires a vault unlock
    // and a Secret Manager entry under that name is never read.
    const operatorDelivery = tenantId === this.tenantId;
    const dek = operatorDelivery ? undefined : this.getVaultDek(tenantId);
    for (const name of bound) {
      if (name === GITHUB_APP_KEY_SECRET) {
        result.github_installation_token = await this.mintGitHubTokenFor(environment, record.project, result, tenantId);
        continue;
      }
      if (operatorDelivery) {
        const value = this.vaultEnv[name];
        if (typeof value !== "string" || value === "") {
          result.unavailable.push({ name, reason: "secret is not set on the daemon" });
          continue;
        }
        result.secrets[name] = value;
        continue;
      }
      if (!this.secretManager) {
        result.unavailable.push({ name, reason: "secret store is not configured" });
        continue;
      }
      if (!dek) {
        result.unavailable.push({ name, reason: "vault key unavailable" });
        continue;
      }
      let stored: TenantCiphertext | null;
      try {
        stored = await this.secretManager.getCiphertext(tenantId, name);
      } catch {
        result.unavailable.push({ name, reason: "secret store unavailable" });
        continue;
      }
      if (!stored) {
        result.unavailable.push({ name, reason: "vault secret not found" });
        continue;
      }
      const aliases = stored.alias && stored.alias !== name ? [stored.alias, name] : [stored.alias ?? name];
      let plaintext: string | null = null;
      for (const alias of aliases) {
        try {
          plaintext = decryptTenantSecret(dek, stored.bytes, alias);
          break;
        } catch {
          // try the next alias candidate, then report plainly below
        }
      }
      if (plaintext === null) {
        result.unavailable.push({ name, reason: "secret could not be decrypted" });
        continue;
      }
      result.secrets[name] = plaintext;
    }
    return result;
  }

  /**
   * Repository bound to an environment or project: explicit config
   * binding wins (operator delivery only), then an owner/repo-shaped
   * project name. Non-operator tenants never see the operator's
   * environmentRepos map (ENC-808): their project slug is the only
   * repository source.
   */
  private resolveVaultRepository(environment: string, project: string | null, allowConfigRepos: boolean): string | null {
    if (allowConfigRepos) {
      const repos = this.githubOpts.environmentRepos ?? {};
      for (const key of [environment, project ?? ""]) {
        const slug = repos[key];
        if (isRepositorySlug(slug)) return slug;
      }
    }
    if (isRepositorySlug(project)) return project;
    return null;
  }

  /**
   * The one place installation selection happens (ENC-808): a
   * registered installation always wins; the config installation is
   * only the operator tenant's fallback when nothing is registered.
   */
  private resolveGitHubInstallationId(tenantId: string): string | undefined {
    return this.store.getGitHubInstallation(tenantId)?.installationId ?? (tenantId === this.tenantId ? this.githubOpts.installationId : undefined);
  }

  /**
   * Shared installation-token minting preamble (ENC-808/ENC-1013): read
   * the minting config and vault app key, then construct the minter for
   * the tenant's installation. Throws GitHubMintingUnavailableError when
   * minting is unconfigured or no installation is registered; callers map
   * that to their own failure policy and keep their own mint error handling.
   */
  private installationMinterFor(tenantId: string): GitHubAppMinter {
    const { appId, apiUrl, fetchFn } = this.githubOpts;
    const key = this.vaultEnv[GITHUB_APP_KEY_SECRET];
    if (!appId || typeof key !== "string" || key === "") {
      throw new GitHubMintingUnavailableError(
        "unconfigured",
        "github app minting is not configured on the daemon",
      );
    }
    const installationId = this.resolveGitHubInstallationId(tenantId);
    if (!installationId) {
      throw new GitHubMintingUnavailableError(
        "no-installation",
        tenantId === this.tenantId
          ? "github app minting is not configured on the daemon"
          : "no github app installation is registered for this tenant",
      );
    }
    return new GitHubAppMinter({ appId, installationId, privateKeyPem: key, apiUrl, fetchFn });
  }

  private async mintGitHubTokenFor(
    environment: string,
    project: string | null,
    result: VaultPullResult,
    tenantId: string,
  ): Promise<VaultPullResult["github_installation_token"]> {
    let minter: GitHubAppMinter;
    try {
      minter = this.installationMinterFor(tenantId);
    } catch (err) {
      if (err instanceof GitHubMintingUnavailableError) {
        result.unavailable.push({
          name: GITHUB_APP_KEY_SECRET,
          reason: err.message,
        });
        return null;
      }
      throw err;
    }
    const repository = this.resolveVaultRepository(environment, project, tenantId === this.tenantId);
    if (!repository) {
      result.unavailable.push({
        name: GITHUB_APP_KEY_SECRET,
        reason: "no repository is bound to this environment",
      });
      return null;
    }
    // Mint failures are per-secret unavailable (ENC-808, both the
    // operator and tenant paths): the pull still delivers every
    // other bound secret instead of failing whole.
    try {
      return await minter.mintRepoToken(repository);
    } catch {
      result.unavailable.push({
        name: GITHUB_APP_KEY_SECRET,
        reason: "github app installation is unavailable",
      });
      return null;
    }
  }

  /**
   * Mint a short-lived installation token scoped to one repository
   * for the acting tenant (ENC-1013): the operator tenant mints under
   * the config installation, every other tenant under its registered
   * installation. The minter's repo lookup doubles as the creation
   * accessibility check, so a failure here means the bound slug is
   * not reachable with that installation. Plain errors only; the
   * token itself never enters logs or events.
   */
  private async mintRepoTokenForTenant(tenantId: string, repository: string): Promise<string> {
    return this.mintTenantRepoToken(tenantId, repository, undefined, {
      onUnavailable: (err) =>
        new RepoBindingValidationError(
          err.kind === "unconfigured"
            ? "github app minting is not configured on the daemon"
            : "Connect GitHub on the Account page before binding a repository to an environment",
        ),
      onMintFailed: (err) => {
        if (err instanceof RepoBindingValidationError || err instanceof VaultValidationError) return err;
        return new RepoBindingValidationError(
          `repository ${repository} is not accessible with the connected GitHub App installation`,
        );
      },
    });
  }

  /**
   * Shared tenant mint: resolve the installation minter, mint a
   * repo-scoped token, and map failures through the caller's
   * factories. Optional fallback permissions retry only on HTTP 422.
   */
  private async mintTenantRepoToken(
    tenantId: string,
    repository: string,
    permissions: Record<string, string> | undefined,
    map: {
      onUnavailable: (err: GitHubMintingUnavailableError) => Error;
      onMintFailed: (err: unknown) => Error;
      fallbackPermissions?: Record<string, string>;
    },
  ): Promise<string> {
    let minter: GitHubAppMinter;
    try {
      minter = this.installationMinterFor(tenantId);
    } catch (err) {
      if (err instanceof GitHubMintingUnavailableError) throw map.onUnavailable(err);
      throw err;
    }
    try {
      return (await minter.mintRepoToken(repository, permissions)).token;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (map.fallbackPermissions && msg.includes("HTTP 422")) {
        try {
          return (await minter.mintRepoToken(repository, map.fallbackPermissions)).token;
        } catch (fallbackErr) {
          throw map.onMintFailed(fallbackErr);
        }
      }
      throw map.onMintFailed(err);
    }
  }

  /**
   * Read an environment's bound repository and clone it into a channel
   * (setup, verify, and run bootstraps share this, ENC-1013). Returns the
   * bound repository (null when unbound) and the redacted clone error, or
   * null on success; never throws clone failures, so each caller keeps its
   * own failure policy (bootstrap and verify surface the string, setup
   * rethrows it). An aborted signal skips the clone (publish-verification
   * shutdown). Baseline capture stays with the bootstrap callers.
   */
  private async cloneBoundEnvironmentRepo(
    channel: ExecChannel,
    tenantId: string,
    environment: string,
    signal?: AbortSignal,
    branch?: string,
  ): Promise<{ repository: string | null; cloneError: string | null }> {
    const repository = this.store.getEnvironment(tenantId, environment)?.repo ?? null;
    if (!repository || signal?.aborted) return { repository, cloneError: null };
    try {
      await this.cloneBoundRepoInto(channel, tenantId, repository, branch);
      return { repository, cloneError: null };
    } catch (err) {
      return {
        repository,
        cloneError: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 4096),
      };
    }
  }

  private async checkoutBoundEnvironmentBranch(
    channel: ExecChannel,
    tenantId: string,
    environment: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<{ repository: string | null; cloneError: string | null }> {
    const repository = this.store.getEnvironment(tenantId, environment)?.repo ?? null;
    if (!repository || signal?.aborted) return { repository, cloneError: null };
    try {
      const token = await this.mintRepoTokenForTenant(tenantId, repository);
      const cloneFn = this.githubOpts.cloneFn;
      if (cloneFn) {
        await cloneFn({ channel, repository, token, branch });
      } else {
        await checkoutBoundRepositoryBranch(channel, repository, token, branch);
      }
      return { repository, cloneError: null };
    } catch (err) {
      return {
        repository,
        cloneError: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 4096),
      };
    }
  }

  /** Clone the bound repository into a session workdir (setup, verify, and run bootstraps share this). */
  private async cloneBoundRepoInto(
    channel: ExecChannel,
    tenantId: string,
    repository: string,
    branch?: string,
  ): Promise<void> {
    const token = await this.mintRepoTokenForTenant(tenantId, repository);
    const cloneFn = this.githubOpts.cloneFn;
    if (cloneFn) {
      await cloneFn({ channel, repository, token, ...(branch ? { branch } : {}) });
      return;
    }
    await cloneBoundRepository(channel, repository, token, branch ? { branch } : undefined);
  }

  /** Best-effort baseline HEAD capture for settle diffing (ENC-1013); never throws. Also records the observed branch at session start (CAC-107) so folded state carries it from the first read. */
  private async captureRepoBaseline(tenantId: string, sessionId: string, channel: ExecChannel): Promise<void> {
    try {
      const base = await captureBaselineHead(channel);
      if (base) this.store.setSessionDiffBase(tenantId, sessionId, base);
      await this.observeHeadBranch(tenantId, sessionId, channel);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[cac] diff baseline capture failed (session ${sessionId}): ${msg}\n`);
    }
  }

  /**
   * Settle-time diff capture (ENC-1013): best-effort, exactly once per
   * session, and NEVER throws into teardown. Runs the git diff through
   * the session channel, redacts and caps it in the helper, and
   * appends one session.diff_captured event (which the fold exposes
   * as state.diff). Any failure (channel, git, event budget) logs and
   * continues so settling and VM destroy always proceed. Sessions
   * without a baseline (non-repo environments, failed clones) skip
   * without issuing a single git command beyond the baseline record
   * check in the registry row.
   */
  private captureSessionDiffNow(tenantId: string, sessionId: string, channel: ExecChannel): Promise<void> {
    const key = `${tenantId}\n${sessionId}`;
    const existing = this.diffCaptureInflight.get(key);
    if (existing) return existing;
    const promise = this.captureSessionDiffNowInner(tenantId, sessionId, channel).finally(() => {
      if (this.diffCaptureInflight.get(key) === promise) this.diffCaptureInflight.delete(key);
    });
    this.diffCaptureInflight.set(key, promise);
    return promise;
  }

  private async captureSessionDiffNowInner(tenantId: string, sessionId: string, channel: ExecChannel): Promise<void> {
    try {
      const reg = this.store.getSessionRecord(tenantId, sessionId);
      const hasBoundRepo = reg?.environment
        ? Boolean(this.store.getEnvironment(tenantId, reg.environment)?.repo)
        : false;
      if (reg && (reg.diff_base || hasBoundRepo)) {
        await this.observeHeadBranch(tenantId, sessionId, channel);
      }
      if (!reg || reg.kind !== "run" || !reg.diff_base) return;
      if (this.store.hasEventType(tenantId, sessionId, "session.diff_captured")) return;
      const captured = await captureGitDiff(channel, reg.diff_base);
      await this.emitSerializedSessionEvent(tenantId, sessionId, "session.diff_captured", {
        base: captured.base,
        diff: captured.diff,
        truncated: captured.truncated,
      });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512);
      process.stderr.write(`[cac] diff capture failed (session ${sessionId}): ${msg}\n`);
    }
  }

  /**
   * Settle-time outbox sweep (CAC-95): best-effort, deduped while
   * in flight exactly like the diff capture above, and NEVER throws
   * into teardown. Reads every file the model placed in the session
   * outbox through the session channel and appends one
   * session.artifact_captured event per 48 KiB chunk part, so the
   * bytes sit in per-tenant transit custody in the event log under
   * the broker message cap. A missing or empty outbox is a clean
   * no-op. A file with a verified COMPLETE artifact (the one
   * assembler proves every part, length, and SHA-256) for the same
   * filename and SHA-256 on the log is not captured again; partial
   * or invalid prior custody re-captures under a new artifact_id.
   * Setup sessions never sweep. Resolves false when the sweep is
   * incomplete (listing failed or any file failed), so retry
   * callers such as the sprite orphan hook can react; teardown
   * callers ignore the verdict and proceed either way.
   */
  private captureSessionArtifactsNow(tenantId: string, sessionId: string, channel: ExecChannel): Promise<boolean> {
    const key = `${tenantId}\n${sessionId}`;
    const existing = this.artifactCaptureInflight.get(key);
    if (existing) return existing;
    const promise = this.captureSessionArtifactsNowInner(tenantId, sessionId, channel).finally(() => {
      if (this.artifactCaptureInflight.get(key) === promise) this.artifactCaptureInflight.delete(key);
    });
    this.artifactCaptureInflight.set(key, promise);
    return promise;
  }

  private async captureSessionArtifactsNowInner(tenantId: string, sessionId: string, channel: ExecChannel): Promise<boolean> {
    try {
      const reg = this.store.getSessionRecord(tenantId, sessionId);
      if (!reg || reg.kind !== "run") return true;
      // The one assembler owns completeness: only a verified
      // complete artifact (every part, length and SHA-256 proven)
      // suppresses a re-capture. Partial or invalid prior custody
      // re-captures whole under a new artifact_id.
      const alreadyCaptured = new Set<string>();
      for (const assembled of assembleCapturedArtifacts(this.store.getEvents(tenantId, sessionId), { withContent: false })) {
        if (assembled.status === "complete") {
          alreadyCaptured.add(`${assembled.filename}\0${assembled.sha256}`);
        }
      }
      // One file at a time: emit its parts, free them, capture the
      // next. A file whose emit fails is diagnosed and skipped;
      // the sweep continues with the next file.
      let emitFailed = false;
      const { listing, failures } = await captureSessionArtifacts(channel, {
        sessionId,
        onFile: async (parts) => {
          let emittedBytes = 0;
          try {
            for (const artifact of parts) {
              if (alreadyCaptured.has(`${artifact.filename}\0${artifact.sha256}`)) continue;
              await this.emitSerializedSessionEvent(tenantId, sessionId, "session.artifact_captured", {
                artifact_id: artifact.artifact_id,
                filename: artifact.filename,
                mime: artifact.mime,
                size: artifact.size,
                sha256: artifact.sha256,
                part_index: artifact.part_index,
                part_count: artifact.part_count,
                content_base64: artifact.content_base64,
              });
              emittedBytes += Buffer.from(artifact.content_base64, "base64").length;
            }
          } catch (err) {
            emitFailed = true;
            const detail = err instanceof Error ? err.message : String(err);
            const line = redactSecrets(
              `[cac] session artifact capture failed (session ${sessionId}): skipped ${SESSION_OUTBOX_DIR}/${parts[0].filename}: ${detail}`,
            ).slice(0, 512);
            process.stderr.write(`${line}\n`);
          }
          return emittedBytes;
        },
      });
      if (listing === "failed") {
        process.stderr.write(
          `[cac] session artifact capture failed (session ${sessionId}): outbox listing failed; no artifacts captured\n`,
        );
      }
      return listing !== "failed" && failures === 0 && !emitFailed;
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 512);
      process.stderr.write(`[cac] session artifact capture failed (session ${sessionId}): ${msg}\n`);
      return false;
    }
  }

  /**
   * Paired settle capture (CAC-95 review F5): diff first, then the
   * outbox sweep, at every site that captures both while the VM is
   * up. Sites keep their ordering around the pair: bootstrap
   * passes `between` for its settle, the zombie reap passes
   * `skipDiff` when a prior attempt already landed the diff.
   */
  private async captureSettleNow(
    tenantId: string,
    sessionId: string,
    channel: ExecChannel,
    opts?: { skipDiff?: boolean; between?: () => void },
  ): Promise<void> {
    if (!opts?.skipDiff) await this.captureSessionDiffNow(tenantId, sessionId, channel);
    opts?.between?.();
    await this.captureSessionArtifactsNow(tenantId, sessionId, channel);
  }

  // ---- per-tenant GitHub App installations (ENC-808) ----
  // Domain logic lives in github-installations.ts (mirroring
  // mcp-tokens.ts); these methods delegate with the daemon's store,
  // GitHub options, and vault app key.

  private githubInstallationOpts(): GitHubInstallationOptions {
    const { appId, installationId, apiUrl, fetchFn } = this.githubOpts;
    return {
      operatorTenantId: this.tenantId,
      configInstallationId: installationId,
      appId,
      apiUrl,
      fetchFn,
      privateKeyPem: this.vaultEnv[GITHUB_APP_KEY_SECRET],
    };
  }

  /** The caller's registered installation, or all-null fields when none. */
  getGitHubInstallationFor(principal: Principal): GitHubInstallationSummary {
    return getGitHubInstallationForTenant(this.store, principal);
  }

  /**
   * Register the GitHub App installation the caller's tenant will
   * mint under. Tenant and dashboard operator principals (ENC-1087,
   * ENC-1127); break-glass principals stay rejected.
   * The app key stays in vaultEnv and is never logged.
   */
  async registerGitHubInstallation(principal: Principal, installationId: unknown): Promise<GitHubInstallationSummary> {
    return registerGitHubInstallationForTenant(this.store, this.githubInstallationOpts(), principal, installationId);
  }

  /** Remove the caller's registration. True only when a row was removed. */
  unregisterGitHubInstallation(principal: Principal): boolean {
    const removed = unregisterGitHubInstallationForTenant(this.store, principal);
    // ENC-1023: unregister disconnects OAuth sign-in and overwrites the token ciphertext.
    if (removed) this.store.setGitHubOAuthConnectionStatus(principal.tenantId, "disconnected", new Date().toISOString());
    const oauthSecret = this.githubOAuthOpts().oauthStateSecret;
    if (removed && this.secretManager && oauthSecret) void this.secretManager.putCiphertext(principal.tenantId, GITHUB_OAUTH_TOKENS_SECRET, GITHUB_OAUTH_TOKENS_SECRET, encryptGitHubOAuthTokens(oauthSecret, { accessToken: "", refreshToken: "", accessExpiresAt: new Date(0).toISOString(), refreshExpiresAt: null })).catch(() => undefined);
    return removed;
  }

  private githubOAuthOpts(): GitHubOAuthOptions {
    const g = this.githubOpts;
    return {
      ...this.githubInstallationOpts(), operatorTenantId: this.tenantId, oauthClientId: g.oauthClientId, oauthClientSecret: g.oauthClientSecret,
      oauthStateSecret: g.oauthStateSecret,
      tokenUrl: g.oauthTokenUrl,
    };
  }

  /** Fresh GitHub installation-flow URL for a tenant or dashboard operator principal (ENC-1023, ENC-1127, ENC-1338). */
  async createGitHubConnectUrl(principal: Principal): Promise<string> {
    return createGitHubConnectUrl(this.store, this.githubOAuthOpts(), principal);
  }

  /** Complete the unauthenticated OAuth callback; tenant resolved only from verified state. */
  async handleGitHubOAuthCallback(input: { code: unknown; state: unknown; installationId: unknown }): Promise<{ tenantId: string; login: string | null }> {
    return handleGitHubOAuthCallback(this.store, this.secretManager, this.githubOAuthOpts(), input);
  }

  /** Fresh user access token for a tenant (refresh persists rotation; failure flips state). */
  async getFreshGitHubAccessToken(tenantId: string): Promise<string> {
    return getFreshGitHubAccessToken(this.store, this.secretManager, this.githubOAuthOpts(), tenantId);
  }

  /** One GitHub App webhook delivery (ENC-1023 P2-B): signature verified over raw bytes inside. */
  handleGitHubWebhook(input: { rawBody: Buffer; signature: unknown; event: unknown; delivery?: unknown }): GitHubWebhookStatus {
    return handleGitHubWebhook(this.store, { webhookSecret: this.githubOpts.webhookSecret }, input.rawBody, input.signature, input.event, input.delivery);
  }

  /** Connect URL when the acting tenant must (re)connect for a GitHub-bound create, else null. */
  async githubConnectUrlIfRequired(principal: Principal): Promise<string | null> {
    return githubConnectUrlIfRequired(this.store, this.secretManager, this.githubOAuthOpts(), principal);
  }

  /**
   * Publish an approved environment from the dashboard, bound to expected revision + sha256.
   * Owner-tenant only (ENC-806): folds the acting tenant only and never
   * resolves the curated read/run fallback.
   */
  async publishEnvironmentFromDashboard(
    name: string,
    expected: { script_revision?: number; script_sha256?: string } | undefined,
    principal: Principal,
  ) {
    const tenantId = principal.tenantId;
    const envState = this.store.foldEnvironmentState(tenantId, name);
    if (!envState) throw new Error(`unknown environment ${name}`);
    if (envState.archived) {
      throw new EnvManagementConflictError("unarchive this environment before publishing");
    }
    if (
      !expected ||
      typeof expected.script_revision !== "number" ||
      !Number.isInteger(expected.script_revision) ||
      expected.script_revision < 1 ||
      typeof expected.script_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(expected.script_sha256)
    ) {
      throw new EnvDecisionValidationError("publish requires script_revision and script_sha256");
    }
    if (this.publishingEnvs.has(tenantId, name) || envState.status === "publishing") {
      throw new EnvDecisionConflictError(`environment ${name} is already publishing`);
    }
    if (envState.status !== "approved") {
      throw new EnvDecisionConflictError(`environment ${name} is not approved (status: ${envState.status})`);
    }
    if (
      envState.approved_script_revision !== expected.script_revision ||
      envState.approved_script_sha256 !== expected.script_sha256
    ) {
      throw new EnvDecisionConflictError(`approved script for ${name} changed; reload before publishing`);
    }
    if (!envState.setup_session_id) {
      throw new Error(`environment ${name} has no setup session`);
    }
    return await this.publishEnvironment(envState.setup_session_id, principal);
  }

  /**
   * Archive or unarchive a named environment via an append-only env.* event.
   * Owner-tenant only (ENC-806): folds the acting tenant only and never
   * resolves the curated read/run fallback.
   */
  async setEnvironmentArchived(name: string, archived: boolean, principal: Principal): Promise<SessionEvent> {
    const tenantId = principal.tenantId;
    if (name === "default") {
      throw new EnvManagementValidationError("the default environment cannot be archived");
    }
    const envState = this.store.foldEnvironmentState(tenantId, name);
    if (!envState) throw new Error(`unknown environment ${name}`);
    if (archived) {
      if (this.publishingEnvs.has(tenantId, name) || envState.status === "publishing") {
        throw new EnvManagementConflictError("wait for publish verification to finish before archiving");
      }
      for (const [, l] of this.live.entriesForTenant(tenantId)) {
        if (l.kind === "setup" && l.environment === name) {
          throw new EnvManagementConflictError(`stop the active setup session for ${name} before archiving`);
        }
      }
      if (envState.archived) {
        throw new EnvManagementConflictError(`environment ${name} is already archived`);
      }
    } else {
      if (!envState.archived) {
        throw new EnvManagementConflictError(`environment ${name} is not archived`);
      }
    }
    if (!envState.setup_session_id) {
      throw new EnvManagementValidationError(`environment ${name} has no setup session to record archive state`);
    }
    return await this.emitSerializedSessionEvent(tenantId, envState.setup_session_id, archived ? "env.archived" : "env.unarchived", {
      environment: name,
      source: "dashboard",
    });
  }

  isSessionLive(sessionId: string, principal: Principal): boolean {
    return this.live.has(principal.tenantId, sessionId);
  }

  liveSessionCount(principal: Principal): number {
    return [...this.live.entriesForTenant(principal.tenantId)].length;
  }

  getSessionEvents(sessionId: string, principal: Principal): SessionEvent[] | null {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) return null;
    return this.store.getEvents(tenantId, sessionId);
  }

  /**
   * Sweep a live session's outbox into custody before an artifact
   * list (CAC-103): files the model wrote after the last settle
   * transfer on the list call itself, through the same
   * captureSessionArtifactsNow path the settle sites use (inflight
   * dedupe and the filename+sha256 already-captured skip included).
   * The tenant comes from the principal, which the artifact routes
   * build from the verified assertion only, so a cross-tenant or
   * unknown session never sweeps: this.live holds no entry under
   * the caller's tenant and the method returns promptly. Non-live
   * sessions serve custody exactly as before. Provisioning sessions
   * also serve existing custody without sweeping: finishSuccessful-
   * Provisioning clears inherited outbox contents before it clears
   * the provisioning flag, so a mid-provisioning sweep would put
   * inherited checkpoint, clone, and bootstrap files into
   * append-only custody. A failed sweep never fails the list:
   * capture already swallows per-file errors and resolves false,
   * which callers ignore here so the caller serves whatever
   * custody already holds.
   */
  async sweepLiveSessionArtifacts(sessionId: string, principal: Principal): Promise<void> {
    const live = this.live.get(principal.tenantId, sessionId);
    if (!live || live.provisioning) return;
    await this.captureSessionArtifactsNow(principal.tenantId, sessionId, live.providerSession.channel);
  }

  /**
   * Assembler-complete, not-yet-acked artifacts for one session
   * (CAC-96), or null when the session does not exist under the
   * principal's tenant. The assembler is the byte-verification
   * authority: incomplete and invalid custody never surfaces
   * here, and neither does a wrong-sha phantom the presence fold
   * may list. Acked ids filter after assembly, so acking the
   * latest copy of a filename never resurrects an earlier copy.
   * Tenant comes from the principal (the artifact routes build
   * it from the verified tenant assertion only).
   */
  private unackedCompleteArtifacts(
    sessionId: string,
    principal: Principal,
    withContent: boolean,
  ): { complete: Extract<AssembledArtifact, { status: "complete" }>[] } | null {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) return null;
    const events = this.store.getEvents(tenantId, sessionId);
    const acked = ackedArtifactIds(events);
    const complete = assembleCapturedArtifacts(events, { withContent }).filter(
      (a): a is Extract<AssembledArtifact, { status: "complete" }> =>
        a.status === "complete" && !acked.has(a.artifact_id),
    );
    return { complete };
  }

  /** Metadata for the session's unacked complete artifacts; null for an unknown or other-tenant session. */
  listSessionArtifacts(sessionId: string, principal: Principal): SessionArtifactInfo[] | null {
    const assembled = this.unackedCompleteArtifacts(sessionId, principal, false);
    if (!assembled) return null;
    return assembled.complete.map((a) => ({
      artifact_id: a.artifact_id,
      filename: a.filename,
      mime: a.mime,
      size: a.size,
      sha256: a.sha256,
    }));
  }

  /**
   * Reassembled, hash-verified bytes for one unacked artifact;
   * null for an unknown session, unknown or cross-tenant artifact
   * id, an acked artifact, or incomplete/invalid custody. The
   * assembler has already verified reassembled length and
   * SHA-256 over the bytes before anything here returns them.
   */
  getSessionArtifactDownload(
    sessionId: string,
    artifactId: string,
    principal: Principal,
  ): { filename: string; mime: string; content: Buffer } | null {
    const assembled = this.unackedCompleteArtifacts(sessionId, principal, true);
    if (!assembled) return null;
    const hit = assembled.complete.find((a) => a.artifact_id === artifactId);
    if (!hit || !hit.content) return null;
    return { filename: hit.filename, mime: hit.mime, content: hit.content };
  }

  /**
   * Acknowledge one unacked complete artifact (CAC-96): appends
   * session.artifact_acked through the serialized session emit
   * and returns the persisted event. Purge is observable, not a
   * rewrite: the append-only log keeps its rows, and the ack
   * ends custody, so list/download stop serving the artifact and
   * the fold drops it. Returns null when the artifact is not
   * currently listable under this tenant (unknown, cross-tenant,
   * already acked, superseded, incomplete, or invalid).
   *
   * Eligibility is checked twice (CAC-96 fix round): once here
   * for a fast not-found, and again inside the serialized emit
   * guard, so two concurrent acks for one artifact cannot both
   * pass. The second guard evaluation sees the first ack landed
   * and refuses; this method then returns null.
   */
  async ackSessionArtifact(
    sessionId: string,
    artifactId: string,
    principal: Principal,
  ): Promise<SessionEvent | null> {
    const stillEligible = (): boolean => {
      const assembled = this.unackedCompleteArtifacts(sessionId, principal, false);
      return !!assembled && assembled.complete.some((a) => a.artifact_id === artifactId);
    };
    if (!stillEligible()) return null;
    try {
      return await this.emitSerializedSessionEvent(
        principal.tenantId,
        sessionId,
        "session.artifact_acked",
        { artifact_id: artifactId },
        undefined,
        stillEligible,
      );
    } catch (err) {
      if (err instanceof SessionEmitGuardRefusedError) return null;
      throw err;
    }
  }

  /**
   * CAC-97 repeat-stop seam: true when the log already carries a
   * teardown stopped event at or after the first terminal event
   * (the event that recorded the outcome). A completing session
   * with one landed must not append another stopped event or
   * settle again on a repeat stop or reap; the ack alone releases
   * it. At-or-after anchors both shapes: a stopped teardown after
   * completed/failed, and a stopped event that is itself the
   * recorded outcome.
   */
  private hasPostOutcomeStoppedEvent(tenantId: string, sessionId: string): boolean {
    const events = this.store.getEvents(tenantId, sessionId);
    let outcomeSeq: number | null = null;
    for (const e of events) {
      if (
        e.type === "session.completed" ||
        e.type === "session.failed" ||
        (e.type === "session.state_changed" &&
          (e.payload.status === "done" || e.payload.status === "failed" || e.payload.status === "stopped"))
      ) {
        outcomeSeq = e.seq;
        break;
      }
    }
    if (outcomeSeq === null) return false;
    const anchor = outcomeSeq;
    return events.some(
      (e) => e.seq >= anchor && e.type === "session.state_changed" && e.payload.status === "stopped",
    );
  }

  /** Stop a live session via checkpointStopSession, or reconcile a non-live active session to stopped. */
  async stopSessionFromDashboard(
    sessionId: string,
    principal: Principal,
  ): Promise<{
    stopped: true;
    was_live: boolean;
    status: SessionStatus;
    checkpoint_id: string | null;
    expires_at: string | null;
  }> {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) {
      throw new Error(`unknown session ${sessionId}`);
    }
    if (this.live.has(tenantId, sessionId)) {
      const res = await this.checkpointStopSession(sessionId, "dashboard", principal);
      return {
        stopped: true,
        was_live: true,
        status: res.status,
        checkpoint_id: res.checkpoint_id,
        expires_at: res.expires_at,
      };
    }
    const state = this.getState(sessionId, principal)!;
    if (isFinishedStatus(state.status)) {
      throw new SessionManagementConflictError(`session ${sessionId} is already ${state.status}`);
    }
    // CAC-97: a held session whose teardown stop already landed
    // waits for the ack alone; a repeat stop appends nothing and
    // settles nothing.
    if (state.status === "completing" && this.hasPostOutcomeStoppedEvent(tenantId, sessionId)) {
      throw new SessionManagementConflictError(`session ${sessionId} is already ${state.status}`);
    }
    await this.pump.drain();
    // ENC-1013: a non-live session may still have a reachable VM after
    // a restart; capture its diff through a rebuilt channel before
    // the stopped event lands. Best-effort (captureSessionDiffNow
    // never throws); the VM itself is left for the reconciler.
    // CAC-95: settle-capture through the same rebuilt channel.
    const rec = this.store.getSessionRecord(tenantId, sessionId);
    if (rec?.provider_ref) {
      const channel = this.channelForSession(tenantId, sessionId, rec);
      if (channel) await this.captureSettleNow(tenantId, sessionId, channel);
    }
    const ev: SessionEvent = {
      tenant_id: tenantId,
      session_id: sessionId,
      seq: this.store.lastSeq(tenantId, sessionId) + 1,
      type: "session.state_changed",
      ts: new Date().toISOString(),
      payload: { status: "stopped", source: "dashboard", reason: "reconciled after restart" },
    };
    await this.broker.publish(ev);
    await this.pump.drain();
    const persisted = this.store
      .getEvents(tenantId, sessionId)
      .some((e) => e.seq === ev.seq && e.type === "session.state_changed");
    if (!persisted) throw new Error("stop event was not persisted (broker delivery failed)");
    // ENC-810: the reconcile branch settles with the reconcile event ts.
    this.settleSession(tenantId, sessionId, ev.ts, "reconcile");
    // CAC-97: the folded status may stay "completing" (or keep a
    // sticky done/failed outcome) while artifacts remain unacked;
    // report the folded status, not the reconcile event's payload.
    return {
      stopped: true,
      was_live: false,
      status: this.getState(sessionId, principal)?.status ?? "stopped",
      checkpoint_id: null,
      expires_at: null,
    };
  }

  /** Resolved zombie stale threshold in ms (ENC-999), for the dashboard. */
  getZombieStaleMs(): number {
    return this.zombieStaleMs;
  }

  /** Humanized configured zombie threshold for conflict messages. */
  private zombieStaleDurationText(): string {
    const ms = this.zombieStaleMs;
    const dayMs = 24 * 60 * 60 * 1000;
    if (ms === dayMs) return "a day";
    if (ms % dayMs === 0) return `${ms / dayMs} days`;
    if (ms % (60 * 60 * 1000) === 0) return `${ms / (60 * 60 * 1000)} hours`;
    if (ms % (60 * 1000) === 0) return `${ms / (60 * 1000)} minutes`;
    return `${Math.round(ms / 1000)} seconds`;
  }

  /**
   * Reap a zombie session (ENC-999 definition, checked on demand): a
   * non-terminal session with no live handle whose last activity is
   * older than the resolved zombie threshold. Delegates to
   * reapZombieSessionCore, shared with the periodic reconciler sweep.
   * Live or still-young sessions are conflicts, never reaped here.
   */
  async reapSessionFromDashboard(
    sessionId: string,
    principal: Principal,
  ): Promise<{ reaped: true; destroyed_sprite: boolean; status: SessionStatus }> {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) {
      throw new Error(`unknown session ${sessionId}`);
    }
    if (this.live.has(tenantId, sessionId)) {
      throw new SessionManagementConflictError(`session ${sessionId} is live; stop it instead`);
    }
    const state = this.getState(sessionId, principal)!;
    if (isFinishedStatus(state.status)) {
      throw new SessionManagementConflictError(`session ${sessionId} is already ${state.status}`);
    }
    const lastActivity = state.last_activity_at || state.created_at;
    const lastMs = Date.parse(lastActivity || "");
    const ageMs = Number.isNaN(lastMs) ? 0 : Date.now() - lastMs;
    if (Number.isNaN(lastMs) || ageMs <= this.zombieStaleMs) {
      throw new SessionManagementConflictError(
        `session ${sessionId} is not stale yet (reapable after ${this.zombieStaleDurationText()} of inactivity)`,
      );
    }
    const core = await this.reapZombieSessionCore(tenantId, sessionId, Date.now());
    if (!core) {
      // Reachable when this call joined an in-flight sweep reap that
      // started before the pre-checks above and then skipped (the
      // session became live, terminal, or young again mid-reap), so
      // the shared result is a skip rather than a destroy.
      throw new SessionManagementConflictError(
        `session ${sessionId} changed state and was not reaped; reload and try again`,
      );
    }
    const ageHours = Math.round(core.ageMs / (60 * 60 * 1000));
    process.stderr.write(
      `[cac] dashboard reap: session ${sessionId}, idle ${ageHours}h, destroyed ${
        core.destroyedRef ?? "no sprite"
      }\n`,
    );
    // CAC-97: a reaped completing session keeps its held (or sticky
    // terminal) folded status until its artifacts ack.
    return { reaped: true, destroyed_sprite: core.destroyedRef !== null, status: this.getState(sessionId, principal)?.status ?? "stopped" };
  }

  /**
   * Shared zombie reap core (ENC-999): the periodic reconciler sweep
   * and reapSessionFromDashboard both land here. Re-checks at reap
   * moment and returns null (skip, no side effects) when the session
   * is live, missing, terminal, or not older than the threshold.
   * Otherwise captures the settle diff (ENC-1013, best-effort),
   * destroys the provider VM when a ref row and destroyByRef exist,
   * appends the terminal stopped event (source reconciler), and
   * settles metering. A destroy failure propagates (no terminal
   * event, so the session stays reappable) except HTTP 404, which is
   * the goal state already reached.
   */
  private reapZombieSessionCore(
    tenantId: string,
    sessionId: string,
    nowMs: number,
  ): Promise<{ destroyedRef: string | null; ageMs: number } | null> {
    const key = `${tenantId}\n${sessionId}`;
    const existing = this.zombieReapInflight.get(key);
    if (existing) return existing;
    const promise = this.reapZombieSessionCoreInner(tenantId, sessionId, nowMs).finally(() => {
      if (this.zombieReapInflight.get(key) === promise) this.zombieReapInflight.delete(key);
    });
    this.zombieReapInflight.set(key, promise);
    return promise;
  }

  private async reapZombieSessionCoreInner(
    tenantId: string,
    sessionId: string,
    nowMs: number,
  ): Promise<{ destroyedRef: string | null; ageMs: number } | null> {
    if (this.live.has(tenantId, sessionId)) return null;
    const state = this.store.foldSessionState(tenantId, sessionId);
    if (!state) return null;
    if (state.status === "done" || state.status === "failed" || state.status === "stopped") return null;
    const lastMs = Date.parse(state.last_activity_at || state.created_at || "");
    if (Number.isNaN(lastMs)) return null;
    const ageMs = nowMs - lastMs;
    if (ageMs <= this.zombieStaleMs) return null;
    // CAC-97: a held session whose teardown stop already landed
    // waits for the ack alone; a reap appends nothing.
    if (state.status === "completing" && this.hasPostOutcomeStoppedEvent(tenantId, sessionId)) return null;
    // Capture before destroy (ENC-1013): the diff event lands while
    // the VM still exists, through a channel rebuilt from the stored
    // provider ref. Destroy before appending the terminal event
    // (boot-sweep pattern): providers without destroyByRef, or
    // sessions with no ref row, have nothing to destroy and proceed
    // straight to the event.
    let destroyedRef: string | null = null;
    const rec = this.store.getSessionRecord(tenantId, sessionId);
    const providerName = state.provider || rec?.provider || null;
    if (providerName) {
      const row = this.store
        .listSessionProviderRefs(providerName)
        .find((r) => r.tenant_id === tenantId && r.session_id === sessionId);
      const provider = this.providers.get(providerName);
      const channel = row
        ? this.channelForSession(tenantId, sessionId, {
            provider: providerName,
            provider_ref: row.provider_ref,
            workdir: rec?.workdir ?? null,
          })
        : null;
      // Skip capture when a prior reap attempt already landed the diff
      // event (its destroy may have failed, leaving the session
      // reappable): exactly one diff_captured per session. A prior
      // failed capture leaves no event, so it still retries here.
      const alreadyCaptured = this.store
        .getEvents(tenantId, sessionId)
        .some((e) => e.type === "session.diff_captured");
      // CAC-95: settle-capture before the destroy below; the
      // assembler's verified-complete dedupe keeps a retried reap
      // from capturing the same artifact twice.
      if (channel) await this.captureSettleNow(tenantId, sessionId, channel, { skipDiff: alreadyCaptured });
      // Re-check after the capture await: a session that became live or
      // terminal while the diff ran must not be destroyed or terminated.
      if (this.live.has(tenantId, sessionId)) return null;
      const latest = this.store.foldSessionState(tenantId, sessionId);
      if (!latest || latest.status === "done" || latest.status === "failed" || latest.status === "stopped") {
        return null;
      }
      // CAC-97: held and already stopped after its outcome: the
      // capture above added custody at most; append nothing.
      if (latest.status === "completing" && this.hasPostOutcomeStoppedEvent(tenantId, sessionId)) {
        return null;
      }
      if (row && provider?.destroyByRef) {
        try {
          await provider.destroyByRef(row.provider_ref);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.includes("HTTP 404")) throw err;
          process.stderr.write(
            `[cac] zombie reap: sprite ${row.provider_ref} already gone (HTTP 404) for session ${sessionId}\n`,
          );
        }
        destroyedRef = row.provider_ref;
      }
    }
    await this.pump.drain();
    const ev: SessionEvent = {
      tenant_id: tenantId,
      session_id: sessionId,
      seq: this.store.lastSeq(tenantId, sessionId) + 1,
      type: "session.state_changed",
      ts: new Date(nowMs).toISOString(),
      payload: { status: "stopped", source: "reconciler", reason: "reaped zombie session" },
    };
    await this.broker.publish(ev);
    await this.pump.drain();
    const persisted = this.store
      .getEvents(tenantId, sessionId)
      .some((e) => e.seq === ev.seq && e.type === "session.state_changed");
    if (!persisted) throw new Error("reap event was not persisted (broker delivery failed)");
    this.settleSession(tenantId, sessionId, ev.ts, "reconcile");
    return { destroyedRef, ageMs };
  }

  /**
   * ENC-999 zombie candidates across every tenant: no live handle,
   * folded status non-terminal, last activity older than the resolved
   * threshold. Both run and setup kinds are in scope. Folds through
   * the store directly (no per-session principal needed).
   */
  private listZombieCandidates(nowMs: number): Array<{ tenantId: string; sessionId: string; ageMs: number }> {
    const out: Array<{ tenantId: string; sessionId: string; ageMs: number }> = [];
    for (const tenantId of this.store.listTenants()) {
      for (const sessionId of this.store.listSessions(tenantId)) {
        if (this.live.has(tenantId, sessionId)) continue;
        const state = this.store.foldSessionState(tenantId, sessionId);
        if (!state) continue;
        if (state.status === "done" || state.status === "failed" || state.status === "stopped") continue;
        const lastMs = Date.parse(state.last_activity_at || state.created_at || "");
        if (Number.isNaN(lastMs)) continue;
        const ageMs = nowMs - lastMs;
        if (ageMs <= this.zombieStaleMs) continue;
        // CAC-97: a held session whose teardown stop already landed
        // waits for the ack alone; it is no zombie candidate.
        if (state.status === "completing" && this.hasPostOutcomeStoppedEvent(tenantId, sessionId)) continue;
        out.push({ tenantId, sessionId, ageMs });
      }
    }
    return out;
  }

  /** Archive or unarchive a terminal session via an append-only event. */
  async setSessionArchived(sessionId: string, archived: boolean, principal: Principal): Promise<SessionEvent> {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) {
      throw new Error(`unknown session ${sessionId}`);
    }
    const state = this.getState(sessionId, principal)!;
    if (archived) {
      if (this.live.has(tenantId, sessionId)) {
        throw new SessionManagementConflictError("stop this session before archiving it");
      }
      // CAC-97: a held session archives only after the ack that
      // empties custody releases it to its terminal outcome.
      if (state.status === "completing") {
        throw new SessionManagementConflictError("acknowledge this session's artifacts before archiving it");
      }
      if (!isFinishedStatus(state.status)) {
        throw new SessionManagementConflictError("stop this session before archiving it");
      }
      if (state.archived) {
        throw new SessionManagementConflictError(`session ${sessionId} is already archived`);
      }
    } else {
      if (!state.archived) {
        throw new SessionManagementConflictError(`session ${sessionId} is not archived`);
      }
    }
    await this.pump.drain();
    const type = archived ? ("session.archived" as const) : ("session.unarchived" as const);
    const ev: SessionEvent = {
      tenant_id: tenantId,
      session_id: sessionId,
      seq: this.store.lastSeq(tenantId, sessionId) + 1,
      type,
      ts: new Date().toISOString(),
      payload: { source: "dashboard" },
    };
    await this.broker.publish(ev);
    await this.pump.drain();
    const persisted = this.store
      .getEvents(tenantId, sessionId)
      .some((e) => e.seq === ev.seq && e.type === type);
    if (!persisted) throw new Error(`${type} event was not persisted (broker delivery failed)`);
    return ev;
  }

  /**
   * Archive every finished, unarchived session for the principal
   * (ENC-1010 bulk archive). Eligibility matches the dashboard Archive
   * finished action: not archived, no live handle, and a finished
   * status (done, failed, or stopped). Each session archives through
   * the single-archive path, so events and conflicts behave exactly
   * as one-at-a-time archiving; a session that stops being eligible
   * mid-sweep is skipped. Returns how many were archived.
   */
  async archiveFinishedSessions(principal: Principal): Promise<number> {
    const states = this.listSessionStates(principal);
    let archived = 0;
    for (const state of states) {
      if (state.archived) continue;
      if (this.isSessionLive(state.session_id, principal)) continue;
      if (!isFinishedStatus(state.status)) continue;
      try {
        await this.setSessionArchived(state.session_id, true, principal);
        archived += 1;
      } catch (err) {
        if (err instanceof SessionManagementConflictError) continue;
        throw err;
      }
    }
    return archived;
  }

  /**
   * Single live session-end operation (CAC-117):
   *   1. check in-flight turn (idle_sweep defers; manual/dashboard throws session_busy)
   *   2. close the stopping gate so no new invocation starts
   *   3. capture checkpoint, or reuse the verified record from a failed retry
   *   4. re-check the in-flight turn after capture
   *   5. settle-capture, persist the stopped event, settle metering
   *   6. park or destroy the sprite, drop the live entry
   * Capture failures keep the sprite alive for manual, dashboard, and
   * idle_sweep stops. Ledger stops fail open: teardown runs without a
   * checkpoint so spend cannot outlive the cap (ENC-811).
   */
  async checkpointStopSession(
    sessionId: string,
    trigger: SessionStopTrigger,
    principal: Principal,
  ): Promise<CheckpointStopResult> {
    const key = `${principal.tenantId}\n${sessionId}`;
    const existing = this.checkpointStopInflight.get(key);
    if (existing) return existing;
    const promise = this.checkpointStopSessionInner(sessionId, trigger, principal).finally(() => {
      if (this.checkpointStopInflight.get(key) === promise) {
        this.checkpointStopInflight.delete(key);
      }
    });
    this.checkpointStopInflight.set(key, promise);
    return promise;
  }

  private async checkpointStopSessionInner(
    sessionId: string,
    trigger: SessionStopTrigger,
    principal: Principal,
  ): Promise<CheckpointStopResult> {
    const tenantId = principal.tenantId;
    const live = this.live.get(tenantId, sessionId);
    if (!live) throw new Error(`no live session ${sessionId}`);

    if (trigger !== "ledger" && live.agent.hasInFlightTurn()) {
      if (trigger === "idle_sweep") {
        return {
          stopped: false,
          deferred: true,
          was_live: true,
          status: this.getState(sessionId, principal)?.status ?? "running",
          checkpoint_id: null,
          expires_at: null,
        };
      }
      throw new SessionCheckpointStopError(
        "session_busy",
        sessionId,
        `session ${sessionId} has an in-flight turn; retry stop after it finishes`,
      );
    }

    // From here the stop owns teardown: new invocations refuse to start
    // (agentFor/withLiveAgent) while capture and teardown run. The gate
    // clears on every exit path so a failed stop stays retryable.
    live.stopping = true;
    try {
      if (live.provisioning && live.abortProvisioning) {
        live.abortProvisioning.abort();
        if (live.provisioningPromise) {
          await live.provisioningPromise.catch(() => undefined);
        }
        if (!this.live.has(live.tenantId, sessionId)) {
          return {
            stopped: true,
            was_live: true,
            status: this.getState(sessionId, principal)?.status ?? "stopped",
            checkpoint_id: null,
            expires_at: null,
          };
        }
      }

      let checkpoint: SessionCheckpointRecord | null = null;
      if (
        live.kind === "run" &&
        this.spriteCheckpointEnabled &&
        providerClaimsCheckpointSupport(live.provider)
      ) {
        // Idempotent capture: a retry after a post-capture failure reuses
        // the verified record instead of creating a second checkpoint.
        checkpoint = this.store.sessionCheckpoints.forSession(tenantId, sessionId, this.clockNow());
        if (checkpoint === null) {
          const reg = this.store.getSessionRecord(tenantId, sessionId);
          const state = this.store.foldSessionState(tenantId, sessionId);
          const envName = live.environment ?? reg?.environment ?? null;
          const envState = envName ? this.store.foldEnvironmentState(tenantId, envName) : null;
          const envRow = envName ? this.store.getEnvironment(tenantId, envName) : null;
          try {
            checkpoint = await captureSessionCheckpoint({
              store: this.store.sessionCheckpoints,
              provider: live.provider,
              channel: live.providerSession.channel,
              tenant_id: tenantId,
              session_id: sessionId,
              source_ref: live.providerSession.provider_ref,
              title: reg?.title ?? state?.title ?? null,
              environment: envName,
              env_revision: envState?.published_script_revision ?? null,
              repo: envRow?.repo ?? null,
              last_activity_at: state?.last_activity_at ?? state?.created_at ?? null,
              now: () => this.clockNow(),
            });
          } catch (err) {
            if (err instanceof SessionCheckpointError) {
              if (trigger === "ledger") {
                // ENC-811: VM teardown runs even when capture fails, so
                // spend cannot outlive the cap. Destroy instead of park.
                const detail = err.message.replace(/[\r\n]/g, " ");
                this.telemetry.log(
                  "ERROR",
                  `ledger checkpoint capture failed session=${sessionId} error=${detail}; tearing down without checkpoint`,
                  { environment: live.environment },
                );
                process.stderr.write(
                  `[cac] ledger checkpoint capture failed (session ${sessionId}): ${detail}; tearing down without checkpoint\n`,
                );
                checkpoint = null;
              } else {
                const code: SessionCheckpointStopErrorCode =
                  err.code === "capture_failed"
                    ? "checkpoint_capture_failed"
                    : err.code === "verification_failed"
                      ? "checkpoint_verification_failed"
                      : "provider_unsupported";
                throw new SessionCheckpointStopError(code, sessionId, err.message, { cause: err });
              }
            } else {
              throw err;
            }
          }
        }
      }

      // Re-check after the long capture: a turn may have started before
      // the gate closed. Ledger stops proceed forced (ENC-811).
      if (trigger !== "ledger" && live.agent.hasInFlightTurn()) {
        if (trigger === "idle_sweep") {
          return {
            stopped: false,
            deferred: true,
            was_live: true,
            status: this.getState(sessionId, principal)?.status ?? "running",
            checkpoint_id: null,
            expires_at: null,
          };
        }
        throw new SessionCheckpointStopError(
          "session_busy",
          sessionId,
          `session ${sessionId} has an in-flight turn; retry stop after it finishes`,
        );
      }

      this.clearHoldHeartbeat(live);
      await live.agent.close();
      await live.agent.flushEvents();
      await this.pump.drain();
      // ENC-1013/CAC-95: capture the settle diff and sweep the outbox
      // after checkpoint capture succeeds, while the VM is still up.
      await this.captureSettleNow(tenantId, sessionId, live.providerSession.channel);

      // Persist the terminal stopped event (with the full checkpoint
      // record) and settle metering BEFORE park/destroy and BEFORE the
      // live entry goes away, so a flush or publish failure throws with
      // the session intact and a retry can reuse the same checkpoint.
      const stoppedEv: SessionEvent = {
        tenant_id: tenantId,
        session_id: sessionId,
        seq: this.store.lastSeq(tenantId, sessionId) + 1,
        type: "session.state_changed",
        ts: new Date(this.clockNow()).toISOString(),
        payload: {
          status: "stopped",
          trigger,
          ...(checkpoint
            ? {
                checkpoint_id: checkpoint.checkpoint_id,
                checkpoint_expires_at: checkpoint.expires_at,
                source_ref: checkpoint.source_ref,
                branch: checkpoint.branch,
                head_commit: checkpoint.head_commit,
                repo: checkpoint.repo,
                title: checkpoint.title,
                environment: checkpoint.environment,
                env_revision: checkpoint.env_revision,
                dirty_at_capture: checkpoint.dirty_at_capture,
                taken_at: checkpoint.taken_at,
                last_activity_at: checkpoint.last_activity_at,
              }
            : {}),
        },
      };
      await this.broker.publish(stoppedEv);
      await this.pump.drain();
      this.settleSession(tenantId, sessionId, stoppedEv.ts, "stop");

      // Option A (CAC-118/CAC-119): when a session checkpoint was captured,
      // park (cold-stop) the source sprite until 30-day expiry instead of
      // deleting it — DELETE /v1/sprites/{name} makes fork fail with
      // 409 sprite_deleted. Replay-only, setup, and kill-switch-off stops
      // still destroy immediately. The stopped event and settlement have
      // landed, so a teardown failure logs loudly and continues.
      try {
        if (checkpoint === null) {
          await live.provider.destroySession(live.providerSession);
        }
      } catch (err) {
        const detail = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]/g, " ");
        this.telemetry.log("ERROR", `session teardown failed session=${sessionId} error=${detail}`, {
          environment: live.environment,
        });
        process.stderr.write(`[cac] session teardown failed (session ${sessionId}): ${detail}\n`);
      }
      this.live.delete(live.tenantId, sessionId);
      // A stopped session's vault credential dies with it.
      this.store.revokeVaultCredentials(tenantId, sessionId);
      this.vaultDeliveredPaths.delete(tenantId, sessionId);
      this.telemetry.counter("cac_sessions_stopped_total", { environment: live.environment });

      return {
        stopped: true,
        was_live: true,
        status: this.getState(sessionId, principal)?.status ?? "stopped",
        checkpoint_id: checkpoint?.checkpoint_id ?? null,
        expires_at: checkpoint?.expires_at ?? null,
      };
    } finally {
      live.stopping = false;
    }
  }

  /**
   * CAC-119 Pass 1 candidates: live run sessions idle >= idleStopMs.
   * No waiting-state gate and no git-clean gate; only deferral is an
   * in-flight turn (handled inside checkpointStopSession).
   */
  private listIdleSweepCandidates(nowMs: number): IdleSweepCandidate[] {
    const out: IdleSweepCandidate[] = [];
    for (const live of this.live.values()) {
      if (live.provisioning || live.kind !== "run") continue;
      const sessionId = live.agent.sessionId;
      const state = this.store.foldSessionState(live.tenantId, sessionId);
      const lastMs = Date.parse(state?.last_activity_at || state?.created_at || "");
      if (Number.isNaN(lastMs)) continue;
      const idleMs = nowMs - lastMs;
      if (idleMs < this.idleStopMs) continue;
      out.push({ tenantId: live.tenantId, sessionId, idleMs });
    }
    return out;
  }

  /**
   * CAC-119 Pass 2 expiry (Option A): delete the parked source sprite
   * when no live session or unexpired checkpoint still references it;
   * otherwise delete only the expired checkpoint (waking on 409
   * sprite_not_running / vm_not_running). Non-404 provider errors keep
   * the store row so the next tick retries.
   */
  private async expireSessionCheckpoint(
    entry: ExpiredCheckpointEntry,
    nowMs: number,
  ): Promise<boolean> {
    if (!this.store.sessionCheckpoints.get(entry.tenantId, entry.checkpointId)) return false;
    let sourceInUse = this.store.sessionCheckpoints.hasActiveCheckpointsForSource(entry.sourceRef, nowMs);
    if (!sourceInUse) {
      for (const live of this.live.values()) {
        if (live.providerSession.provider_ref === entry.sourceRef) {
          sourceInUse = true;
          break;
        }
      }
    }
    const provider = this.providers.get(SPRITES_PROVIDER_NAME);
    if (!sourceInUse) {
      // No delete path for the parked source: keep the row so a later
      // pass retries instead of orphaning the provider sprite.
      if (!provider?.destroyByRef) return false;
      try {
        await provider.destroyByRef(entry.sourceRef);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes("HTTP 404")) throw err;
      }
    } else if (!provider?.deleteCheckpoint) {
      // Source still in use but the provider cannot delete one
      // checkpoint: keep the row for a later retry.
      return false;
    } else {
      try {
        await provider.deleteCheckpoint(entry.sourceRef, entry.checkpointId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("HTTP 404")) {
          // Already deleted provider-side.
        } else if (msg.includes("sprite_not_running") || msg.includes("vm_not_running")) {
          const ch = provider.channelForRef?.(entry.sourceRef, null);
          if (ch) await ch.run("true", { timeout_ms: 30_000 });
          try {
            await provider.deleteCheckpoint(entry.sourceRef, entry.checkpointId);
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            if (!retryMsg.includes("HTTP 404")) throw retryErr;
          }
        } else {
          throw err;
        }
      }
    }
    return this.store.sessionCheckpoints.delete(entry.tenantId, entry.checkpointId);
  }

  async stopSession(sessionId: string, principal: Principal): Promise<CheckpointStopResult> {
    return this.checkpointStopSession(sessionId, "manual", principal);
  }

  getState(sessionId: string, principal: Principal): SessionState | null {
    const tenantId = principal.tenantId;
    return this.store.foldSessionState(tenantId, sessionId);
  }

  /**
   * Live working diff of a session workspace against its recorded
   * baseline (ENC-1066). Tenant comes from the principal only. Reads
   * git through the live channel, or a rebuilt channel when the
   * workspace is still reachable after a restart. Never falls back
   * to the settle-time captured diff, and never returns an empty
   * clean result for a missing workspace or a git failure.
   */
  async getSessionWorkingDiff(sessionId: string, principal: Principal): Promise<SessionWorkingDiff> {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) {
      throw new SessionWorkingDiffError("unknown_session", "unknown session");
    }
    const rec = this.store.getSessionRecord(tenantId, sessionId);
    const channel = this.channelForSession(tenantId, sessionId, rec);
    if (!channel) {
      throw new SessionWorkingDiffError("workspace_unavailable", "session workspace is unavailable");
    }
    if (!rec?.diff_base) {
      throw new SessionWorkingDiffError("no_baseline", "session has no git baseline");
    }
    try {
      return await captureWorkingDiff(channel, rec.diff_base, sessionId);
    } catch (err) {
      if (err instanceof WorkingDiffCaptureError) {
        throw new SessionWorkingDiffError(err.code, err.message);
      }
      throw err;
    }
  }

  /**
   * Pull requests linked to a session (ENC-1069): the environment's
   * bound repository plus the workspace head branch. Tenant comes
   * from the principal only. The installation token stays on the
   * daemon; GitHub is called only after the bound repo is proven
   * reachable with the caller's own installation.
   */
  /** List session checkpoints for the acting tenant (CAC-120). Internal `source_ref` stays daemon-private. */
  listSessionCheckpoints(
    principal: Principal,
    opts?: { environment?: string; branch?: string | null; includeExpired?: boolean },
  ): SessionCheckpointSummary[] {
    return this.store.sessionCheckpoints
      .list({
        tenantId: principal.tenantId,
        environment: opts?.environment,
        branch: opts?.branch,
        includeExpired: opts?.includeExpired ?? false,
        now: this.clockNow(),
      })
      .map((rec) => ({
        checkpoint_id: rec.checkpoint_id,
        session_id: rec.session_id,
        environment: rec.environment,
        repo: rec.repo,
        branch: rec.branch,
        head_commit: rec.head_commit,
        title: rec.title,
        taken_at: rec.taken_at,
        last_activity_at: rec.last_activity_at,
        expires_at: rec.expires_at,
        dirty_at_capture: rec.dirty_at_capture,
      }));
  }

  /** List live branches for a repo-bound environment using the tenant GitHub installation (CAC-120). */
  async listEnvironmentBranches(environment: string, principal: Principal): Promise<EnvironmentBranchList> {
    const env = this.getEnvironmentState(environment, principal);
    if (!env) {
      throw new EnvironmentBranchError("unknown_environment", "unknown environment");
    }
    if (!env.repo) {
      throw new EnvironmentBranchError("no_repository", "environment has no bound repository");
    }
    const token = await this.mintTenantRepoToken(principal.tenantId, env.repo, GITHUB_BRANCH_READ_PERMISSIONS, {
      onUnavailable: (err) =>
        new EnvironmentBranchError(
          err.kind === "unconfigured" ? "minting_unconfigured" : "no_installation",
          err.kind === "unconfigured"
            ? "github app minting is not configured on the daemon"
            : "no github app installation is registered for this tenant",
        ),
      onMintFailed: () => new EnvironmentBranchError("github_failed", "github request failed"),
    });
    const { default_branch, branches } = await listRepositoryBranches(
      this.githubPrClientOpts(),
      token,
      env.repo,
    );
    return {
      environment: env.name,
      repo: env.repo,
      default_branch,
      branches,
    };
  }

  async listSessionPullRequests(sessionId: string, principal: Principal): Promise<SessionPullRequestList> {
    const ctx = await this.sessionPullRequestContext(sessionId, principal, GITHUB_PR_READ_PERMISSIONS);
    const pull_requests = await listPullRequestsForHead(this.githubPrClientOpts(), ctx.token, ctx.repo, ctx.headBranch);
    return {
      session_id: sessionId,
      repo: ctx.repo,
      head_branch: ctx.headBranch,
      pull_requests,
    };
  }

  /** Full pull-request detail for the in-app viewer, including capped file patches. */
  async getSessionPullRequest(
    sessionId: string,
    number: number,
    principal: Principal,
  ): Promise<SessionPullRequestDetail> {
    const ctx = await this.sessionPullRequestContext(sessionId, principal, GITHUB_PR_DETAIL_PERMISSIONS, GITHUB_PR_READ_PERMISSIONS);
    return fetchSessionPullRequestDetail(
      this.githubPrClientOpts(),
      ctx.token,
      sessionId,
      ctx.repo,
      ctx.headBranch,
      number,
    );
  }

  /**
   * Merge a session-linked pull request with the tenant installation
   * token. GitHub branch protection stays in force: a blocked or
   * conflicting pull request answers not_mergeable, never an admin
   * bypass.
   */
  async mergeSessionPullRequest(
    sessionId: string,
    number: number,
    mergeMethod: PullRequestMergeMethod,
    principal: Principal,
  ): Promise<SessionPullRequestMergeResult> {
    const ctx = await this.sessionPullRequestContext(
      sessionId,
      principal,
      GITHUB_PR_MERGE_PERMISSIONS,
      GITHUB_PR_MERGE_FALLBACK_PERMISSIONS,
    );
    const result = await mergeSessionPullRequest(
      this.githubPrClientOpts(),
      ctx.token,
      sessionId,
      ctx.repo,
      ctx.headBranch,
      number,
      mergeMethod,
    );
    try {
      this.store.appendAuditEvent(principal.tenantId, {
        action: "session_pull_request_merged",
        session_id: sessionId,
        pull_request: number,
        merge_method: mergeMethod,
        sha: result.sha,
        actor_tenant_id: principal.tenantId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[cac] merge audit append failed (session ${sessionId}): ${msg}\n`);
    }
    return result;
  }

  private githubPrClientOpts(): { apiUrl?: string; fetchFn?: typeof fetch } {
    return { apiUrl: this.githubOpts.apiUrl, fetchFn: this.githubOpts.fetchFn };
  }

  /**
   * Resolve repo, head branch, and a minted installation token for
   * one session. Cross-tenant and unknown ids share the unknown
   * session error. The token never leaves this daemon.
   */
  private async sessionPullRequestContext(
    sessionId: string,
    principal: Principal,
    permissions: Record<string, string>,
    fallbackPermissions?: Record<string, string>,
  ): Promise<{ tenantId: string; repo: string; headBranch: string; token: string }> {
    const tenantId = principal.tenantId;
    if (!this.store.sessionExists(tenantId, sessionId)) {
      throw new SessionPullRequestError("unknown_session", "unknown session");
    }
    const rec = this.store.getSessionRecord(tenantId, sessionId);
    const repo = rec?.environment ? (this.store.getEnvironment(tenantId, rec.environment)?.repo ?? null) : null;
    if (!repo) {
      throw new SessionPullRequestError("no_repository", "session has no bound repository");
    }
    let headBranch = rec?.head_branch ?? null;
    const channel = this.channelForSession(tenantId, sessionId, rec);
    if (channel) {
      const live = await this.observeHeadBranch(tenantId, sessionId, channel);
      if (live) headBranch = live;
    }
    if (!headBranch) {
      throw new SessionPullRequestError("no_head_branch", "session has no head branch");
    }
    const token = await this.mintPullRequestTokenForTenant(tenantId, repo, permissions, fallbackPermissions);
    return { tenantId, repo, headBranch, token };
  }

  /**
   * Mint a repo-scoped token for one pull-request operation.
   * Repo lookup inside minting is the installation-membership check.
   * Fallback retries only on HTTP 422. Failures log the status-only
   * mint reason; 404 maps to repository-inaccessible.
   */
  private async mintPullRequestTokenForTenant(
    tenantId: string,
    repository: string,
    permissions: Record<string, string>,
    fallbackPermissions?: Record<string, string>,
  ): Promise<string> {
    return this.mintTenantRepoToken(tenantId, repository, permissions, {
      fallbackPermissions,
      onUnavailable: (err) =>
        new SessionPullRequestError(
          err.kind === "unconfigured" ? "minting_unconfigured" : "no_installation",
          err.message,
        ),
      onMintFailed: (err) => {
        const msg = err instanceof Error ? err.message : "github request failed";
        process.stderr.write(`[cac] github mint failed: ${msg}\n`);
        if (msg.includes("HTTP 404")) {
          return new SessionPullRequestError(
            "github_failed",
            `repository ${repository} is not accessible with the connected GitHub App installation`,
          );
        }
        return new SessionPullRequestError("github_failed", "github request failed");
      },
    });
  }

  /**
   * Live channel for a non-provisioning session, else a rebuilt
   * channelForRef channel when the workspace may still be reachable.
   */
  private channelForSession(
    tenantId: string,
    sessionId: string,
    rec: { provider: string; provider_ref: string | null; workdir: string | null } | null,
  ): ExecChannel | null {
    const live = this.live.get(tenantId, sessionId);
    if (live && !live.provisioning) return live.providerSession.channel;
    if (live) return null;
    if (!rec?.provider) return null;
    const provider = this.providers.get(rec.provider);
    if (!rec.provider_ref && !rec.workdir) return null;
    return provider?.channelForRef?.(rec.provider_ref ?? "", rec.workdir) ?? null;
  }

  listSessions(principal: Principal): string[] {
    const tenantId = principal.tenantId;
    return this.store.listSessions(tenantId);
  }

  /** Folded state for every session of the tenant (session.list / dashboard). */
  listSessionStates(principal: Principal): SessionState[] {
    const tenantId = principal.tenantId;
    return this.store.listSessionStates(tenantId);
  }

  /**
   * Append an intent note to a session's event log (dashboard note form).
   * The note is an event and nothing more: it performs no action; Tensor
   * sees it via the persisted log (Phase 4 hook). For a live session the
   * note goes through the agent's outbox, which owns the seq counter; for
   * a stopped session the daemon publishes directly with the next seq.
   * Either way the event travels the broker and is verified persisted
   * before this returns.
   */
  async addIntentNote(sessionId: string, text: string, principal: Principal): Promise<SessionEvent> {
    const tenantId = principal.tenantId;
    const trimmed = typeof text === "string" ? text.trim() : "";
    if (!trimmed) throw new Error("note text is required");
    if (trimmed.length > 4000) throw new Error("note text too long (max 4000 chars)");
    if (!this.store.sessionExists(tenantId, sessionId)) {
      throw new Error(`unknown session ${sessionId}`);
    }
    let ev: SessionEvent;
    const live = this.live.get(tenantId, sessionId);
    if (live) {
      ev = live.agent.emitIntentNote(trimmed);
      await live.agent.flushEvents();
    } else {
      ev = {
        tenant_id: tenantId,
        session_id: sessionId,
        seq: this.store.lastSeq(tenantId, sessionId) + 1,
        type: "intent.note_left",
        ts: new Date().toISOString(),
        payload: { text: trimmed, source: "dashboard" },
      };
      await this.broker.publish(ev);
    }
    await this.pump.drain();
    const persisted = this.store
      .getEvents(tenantId, sessionId)
      .some((e) => e.seq === ev.seq && e.type === "intent.note_left");
    if (!persisted) throw new Error("intent note was not persisted (broker delivery failed)");
    return ev;
  }

  // ---- Phase 4: waiting state + terminal outcomes ----

  /**
   * Emit one intent-level event through a LIVE session's agent (the outbox
   * owns the seq counter), drain the pump, and verify the event persisted
   * before returning — the same discipline as addIntentNote.
   */
  private async emitViaLiveAgent(
    sessionId: string,
    principal: Principal,
    emit: (agent: SessionAgent) => SessionEvent,
  ): Promise<SessionEvent> {
    const live = await this.assertLiveSpend(sessionId, principal);
    const tenantId = principal.tenantId;
    const ev = emit(live.agent);
    await live.agent.flushEvents();
    await this.pump.drain();
    const persisted = this.store
      .getEvents(tenantId, sessionId)
      .some((e) => e.seq === ev.seq && e.type === ev.type);
    if (!persisted) throw new Error(`${ev.type} event was not persisted (broker delivery failed)`);
    return ev;
  }

  /**
   * Put the session into the waiting state (session.set_waiting): Tensor is
   * blocked on Sean for a decision or an approval. Emits session.waiting
   * with the question; the fold exposes it as state.waiting and the wake
   * engine records a wake for the hook.
   */
  async setWaiting(sessionId: string, question: string, principal: Principal): Promise<SessionEvent> {
    const q = typeof question === "string" ? question.trim() : "";
    if (!q) throw new Error("question is required");
    if (q.length > 4000) throw new Error("question too long (max 4000 chars)");
    // CAC-97: a session with a recorded terminal outcome never
    // enters waiting again; no session.waiting event, no wake.
    const state = this.getState(sessionId, principal);
    if (state && (state.status === "completing" || isFinishedStatus(state.status))) {
      throw new Error(`session ${sessionId} is already ${state.status}`);
    }
    return this.emitViaLiveAgent(sessionId, principal, (agent) => agent.setWaiting(q));
  }

  /**
   * Leave the waiting state (session.clear_waiting): emits session.resumed.
   * Resume is EXPLICIT — no other tool call clears waiting implicitly — so
   * the log always shows exactly when Tensor picked the session back up.
   */
  async clearWaiting(sessionId: string, principal: Principal): Promise<SessionEvent> {
    return this.emitViaLiveAgent(sessionId, principal, (agent) => agent.clearWaiting());
  }

  /**
   * Mark the session's work complete (session.complete): emits
   * session.completed, the terminal-outcome marker that distinguishes
   * finished work from an abandoned session (a bare stop). This does NOT
   * tear the session down — session.stop remains the teardown step.
   */
  async completeSession(sessionId: string, principal: Principal, summary?: string): Promise<SessionEvent> {
    const s = typeof summary === "string" ? summary.trim() : "";
    if (s.length > 4000) throw new Error("summary too long (max 4000 chars)");
    const ev = await this.emitViaLiveAgent(sessionId, principal, (agent) => agent.completeSession(s || undefined));
    await this.captureSettleForLive(principal, sessionId);
    return ev;
  }

  /** Mark the session's work failed (session.fail): emits session.failed. */
  async failSession(sessionId: string, principal: Principal, error?: string): Promise<SessionEvent> {
    const s = typeof error === "string" ? error.trim() : "";
    if (s.length > 4000) throw new Error("error text too long (max 4000 chars)");
    const ev = await this.emitViaLiveAgent(sessionId, principal, (agent) => agent.failSession(s || undefined));
    await this.captureSettleForLive(principal, sessionId);
    return ev;
  }

  /** Agent-terminal capture (ENC-1013): re-check spend, then diff once
   * at complete/fail while the VM is live. Stop captures nothing again.
   * CAC-95: the outbox also sweeps here as a safety net, so custody
   * lands even when no stop follows; the teardown sweep dedupes
   * against the verified-complete artifacts already on the log. */
  private async captureSettleForLive(principal: Principal, sessionId: string): Promise<void> {
    const live = await this.assertLiveSpend(sessionId, principal);
    await this.captureSettleNow(principal.tenantId, sessionId, live.providerSession.channel);
  }

  // ---- Phase 4: wake feed + DLQ (read surfaces for dashboard / hook) ----

  /** Undelivered wake records, oldest first — the hook feed. */
  listPendingWakes(principal: Principal): WakeRecord[] {
    return this.store.listWakeRecords(principal.tenantId, { undeliveredOnly: true });
  }

  /** All wake records for the tenant, oldest first (dashboard system feed). */
  listAllWakeRecords(principal: Principal): WakeRecord[] {
    return this.store.listWakeRecords(principal.tenantId);
  }

  /**
   * Paged wake records (ENC-1010). Scope pending keeps the legacy hook
   * order (id ASC); delivered is newest first (id DESC); all reads as
   * the pending group first (id DESC inside the group), then the
   * delivered group (id DESC), so a page that crosses the group
   * boundary fills from the head of the delivered group.
   */
  listWakeRecordsPaged(
    principal: Principal,
    opts: { scope: "pending" | "delivered" | "all"; limit: number; offset: number },
  ): {
    records: WakeRecord[];
    total: number;
    pending_total: number;
    delivered_total: number;
    limit: number;
    offset: number;
    scope: "pending" | "delivered" | "all";
  } {
    const tenantId = principal.tenantId;
    const pendingTotal = this.store.countWakeRecords(tenantId, { undeliveredOnly: true });
    const deliveredTotal = this.store.countWakeRecords(tenantId, { deliveredOnly: true });
    let records: WakeRecord[];
    let total: number;
    if (opts.scope === "pending") {
      records = this.store.listWakeRecords(tenantId, {
        undeliveredOnly: true,
        limit: opts.limit,
        offset: opts.offset,
        order: "asc",
      });
      total = pendingTotal;
    } else if (opts.scope === "delivered") {
      records = this.store.listWakeRecords(tenantId, {
        deliveredOnly: true,
        limit: opts.limit,
        offset: opts.offset,
        order: "desc",
      });
      total = deliveredTotal;
    } else if (opts.offset < pendingTotal) {
      const pendingTake = Math.min(opts.limit, pendingTotal - opts.offset);
      records = this.store.listWakeRecords(tenantId, {
        undeliveredOnly: true,
        limit: pendingTake,
        offset: opts.offset,
        order: "desc",
      });
      if (records.length < opts.limit) {
        records = records.concat(
          this.store.listWakeRecords(tenantId, {
            deliveredOnly: true,
            limit: opts.limit - records.length,
            offset: 0,
            order: "desc",
          }),
        );
      }
      total = pendingTotal + deliveredTotal;
    } else {
      records = this.store.listWakeRecords(tenantId, {
        deliveredOnly: true,
        limit: opts.limit,
        offset: opts.offset - pendingTotal,
        order: "desc",
      });
      total = pendingTotal + deliveredTotal;
    }
    return {
      records,
      total,
      pending_total: pendingTotal,
      delivered_total: deliveredTotal,
      limit: opts.limit,
      offset: opts.offset,
      scope: opts.scope,
    };
  }

  /** Mark one wake record delivered (hook CLI, after surfacing it). */
  markWakeDelivered(id: number, principal: Principal): boolean {
    return this.store.markWakeDelivered(principal.tenantId, id);
  }

  /** Dead-lettered broker messages for the tenant (dashboard system section). */
  async listDlq(principal: Principal): Promise<DlqEntry[]> {
    return this.broker.listDlq(principal.tenantId);
  }

  // ---- per-user MCP tokens (ENC-803) ----

  createMcpToken(principal: Principal, label: unknown): MintedMcpToken {
    return mintMcpTokenForTenant(this.store, principal.tenantId, label);
  }

  listMcpTokens(principal: Principal): McpTokenSummary[] {
    return listMcpTokensForTenant(this.store, principal.tenantId);
  }

  /** True only when this call revoked the token under the acting tenant. */
  revokeMcpToken(principal: Principal, tokenId: string): boolean {
    return revokeMcpTokenForTenant(this.store, principal.tenantId, tokenId);
  }

  /**
   * Resolve a presented per-user MCP token to its tenant principal, or
   * null for unknown or revoked tokens. The presented value itself is
   * never logged; resolution stamps last_used_at on a hit.
   */
  resolveMcpTokenPrincipal(presented: string): Principal | null {
    return resolveMcpTokenPrincipalFromStore(this.store, presented);
  }

  /** Pump until every published event is persisted (tests / graceful paths). */
  async flushEvents(): Promise<void> {
    await this.pump.drain();
  }
}
