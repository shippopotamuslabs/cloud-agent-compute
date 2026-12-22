import type { MANAGEMENT_API_VERSION } from "../daemon.js";
import type { LegacyUsageTotals, UsageProviderRow, UsageRateCardRow, UsageTotals, UsageWindowBasis } from "../metering.js";
import type { MintedMcpToken } from "../mcp-tokens.js";
import type { McpTokenSummary } from "../store.js";
import type {
  AdminRateCardUsageRow,
  AdminTenantTotals,
  AdminUsageSummary,
  EnvironmentState,
  SessionDiffInfo,
  SessionState,
} from "../types.js";

export type { AdminRateCardUsageRow, AdminTenantTotals, AdminUsageSummary };

export interface SessionSummary {
  session_id: string;
  kind?: string;
  status: string;
  live?: boolean;
  archived?: boolean;
  archived_at?: string | null;
  environment?: string | null;
  project?: string | null;
  provider?: string | null;
  /** Agent-supplied plain-language name from creation (ENC-1011); null or absent when unnamed. */
  title?: string | null;
  created_at?: string | null;
  last_activity_at?: string | null;
  event_count: number;
  waiting_question?: string | null;
  todo_progress?: { done: number; total: number };
  last_error?: string | null;
  completion_summary?: string | null;
}

export type SessionDetail = Omit<SessionState, "diff"> & {
  live?: boolean;
  /** Settle-time diff capture (ENC-1013). Optional because detail responses served before that deploy carry no diff field. */
  diff?: SessionDiffInfo | null;
};

/** Facets over the full unfiltered session set (ENC-1010 paged envelope). */
export interface SessionFacets {
  status: Record<string, number>;
  environments: Record<string, number>;
  /** Archived sessions sit outside the five status buckets, as in the funnel menu. */
  archived: number;
}

export interface SessionEventRow {
  seq: number;
  type: string;
  ts: string;
  payload: Record<string, unknown>;
}

export type EnvironmentView = EnvironmentState & {
  session_count?: number;
  live_session_count?: number;
  setup_session_live?: boolean;
  /** ENC-1003 dashboard enrichment: true for ENC-806 curated slugs (operator-owned or tenant-projected). */
  curated_default?: boolean;
};

export interface SystemDlqItem {
  type: string;
  session_id: string;
  seq: number;
  attempts: number;
  dead_lettered_at: string;
  last_error?: string;
}

export interface SystemProviderInfo {
  name: string;
  available: boolean;
  reason?: string | null;
}

export interface SystemWakeRecord {
  id?: number;
  condition: string;
  session_id: string;
  event_seq: number;
  created_at: string;
  delivered: boolean;
}

export interface SystemSpriteQuota {
  limit: number;
  in_use: number;
  checkpoint_in_use?: number;
  holders: { name: string; session_id: string | null; kind?: "session" | "checkpoint" }[];
}

export interface SystemStorageStats {
  tenants: { tenantId: string; events: number; payloadBytes: number }[];
  database: { bytes: number; freelistBytes: number };
  files: { eventsDbBytes: number; eventsDbWalBytes: number } | null;
  dataDirFreeBytes: number | null;
  tenant_event_budget_bytes?: number | null;
}

export interface SystemPayload {
  dlq_count: number;
  dlq: SystemDlqItem[];
  version?: string;
  tenant_id?: string;
  started_at?: string;
  uptime_ms?: number;
  broker?: string;
  sse_clients?: number;
  providers?: SystemProviderInfo[];
  sprites_quota?: SystemSpriteQuota;
  webhook?: { configured: boolean };
  /** Resolved zombie stale threshold (ENC-999); operator payload only. */
  zombie_stale_ms?: number;
  storage?: SystemStorageStats;
  counts?: {
    sessions_total: number;
    sessions_live: number;
    sessions_waiting: number;
    sessions_archived?: number;
    environments_total?: number;
    environments_pending_approval: number;
    environments_publishing?: number;
    environments_archived?: number;
  };
  wakes?: {
    pending: number;
    total: number;
    recent?: SystemWakeRecord[];
  };
}

export type { LegacyUsageTotals, UsageProviderRow, UsageRateCardRow, UsageTotals, UsageWindowBasis } from "../metering.js";

export interface UsagePayload {
  tenantId: string;
  period: { from: string; to: string };
  rateCardVersion: string;
  currency: string;
  /** Metered totals only (records carrying activeMs, ENC-1143). */
  totals: UsageTotals;
  /** Legacy pre-metering totals only (records with no activeMs). */
  legacy: LegacyUsageTotals;
  byProvider: UsageProviderRow[];
  /** Metered records by cited rate-card version; sums to totals. */
  byRateCard: UsageRateCardRow[];
  windowBasis: UsageWindowBasis;
}

export interface AccountInfo {
  tenantId: string;
  kind: "tenant" | "operator";
  entitlement: "entitled" | "not-entitled" | "unavailable" | "operator";
  managementApiVersion: typeof MANAGEMENT_API_VERSION;
}

export type McpTokenInfo = McpTokenSummary;

export type MintedMcpTokenInfo = MintedMcpToken;

export interface SessionsFilterState {
  query: string;
  /** Selected status category ids (active/waiting/done/failed/stopped); all five by default. */
  statusCategories: string[];
  /** Archived sessions shown (orthogonal to statusCategories); off by default. */
  includeArchived: boolean;
  /** Selected environments; null means all selected (unfiltered). */
  environments: string[] | null;
  kind: string;
  sortBy: string;
  sortDir: "asc" | "desc";
}

export interface EnvFilterState {
  query: string;
  status: string;
  provider: string;
  archivedMode: "exclude" | "only" | "include";
}

export interface ToolCallFilterState {
  query: string;
  status: string;
  newestFirst: boolean;
}

export type ToastTone = "ok" | "err" | "info";

/** Paged GET /api/wake envelope (ENC-1010); absent params answer the legacy pending bare array. */
export interface WakePagedResponse {
  records: SystemWakeRecord[];
  total: number;
  pending_total: number;
  delivered_total: number;
  limit: number;
  offset: number;
  scope: string;
}

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

export interface AdminTenantRow {
  tenant_id: string;
  events: number;
  payload_bytes: number;
  usage: AdminUsageSummary;
  /** Optional: payloads from a daemon predating the current-period rollup omit it. */
  current?: AdminUsageSummary;
  /** Optional: true when both windows selected the identical record set (ENC-1143). */
  usage_windows_identical?: boolean;
  rate_card_version: string;
}

export interface AdminRateCard {
  version: string;
  currency: string;
  providers: { provider: string; micros_per_hour: number }[];
}

export interface AdminTenantsPayload {
  tenants: AdminTenantRow[];
  /** Optional: payloads predating the period labels omit these fields. */
  period?: { from: string; to: string };
  currentPeriod?: { from: string; to: string };
  /** Optional: window basis ids (ENC-1143); trailing is stopped_at, current is started_at. */
  periodBasis?: "stopped_at";
  currentPeriodBasis?: "started_at";
  totalCurrent?: AdminTenantTotals;
  budget_bytes: number | null;
  rate_card: AdminRateCard;
}

export interface AdminVaultStatus {
  secret_manager_configured: boolean;
  project_id: string | null;
}

export interface AdminRecentReap {
  name: string;
  tenant_id: string | null;
  session_id: string | null;
  reaped_at: string;
}

export interface AdminRecentZombieReap {
  tenant_id: string | null;
  session_id: string;
  sprite_name: string | null;
  age_ms: number;
  reaped_at: string;
}

export interface AdminReconcilerStatus {
  last_run_at: string | null;
  last_reaped: number;
  inflight: boolean;
  candidates: number;
  recent_reaps: AdminRecentReap[];
  // Optional: a production daemon predating the ENC-999 deploy omits
  // these, and the panel renders unchanged without them.
  zombie_sessions_reaped?: number;
  recent_zombie_reaps?: AdminRecentZombieReap[];
}

export type ThemePref = "auto" | "dark" | "light";

export type LiveConnectionState = "connecting" | "on" | "off";

export interface NavBadges {
  sessionsWaiting: number;
  envsPending: number;
  systemDlq: number;
}
