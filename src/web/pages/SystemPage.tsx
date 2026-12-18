import { useCallback, useEffect, useRef, useState } from "react";
import { formatBytes, formatDuration, wakeConditionLabel } from "../../dashboard-format.js";
import { api } from "../api.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { SystemPayload, SystemSpriteQuota, SystemWakeRecord, WakePagedResponse } from "../types.js";

interface SystemLoad {
  sys: SystemPayload | null;
  loadError: string | null;
}

function useSystemPayload(
  title: string,
  refreshTick: number,
  onLoaded?: (sys: SystemPayload) => void,
): SystemLoad {
  const [sys, setSys] = useState<SystemPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    document.title = title;
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<SystemPayload>("/api/system")
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        setSys(res);
        setLoadError(null);
        onLoadedRef.current?.(res);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [refreshTick, title]);

  return { sys, loadError };
}

function SystemLoading(load: SystemLoad) {
  if (load.loadError && load.sys === null) {
    return <p className="err">{`Load failed (${load.loadError}). Reload to try again.`}</p>;
  }
  if (load.sys === null) {
    return <p className="muted">Loading...</p>;
  }
  return null;
}

function SpriteQuotaPanel({ quota }: { quota: SystemSpriteQuota | undefined }) {
  return (
    <section className="system-panel">
      <h2>Sprites</h2>
      <div className="body">
        {!quota ? (
          <p className="muted">Sprite quota is unavailable until the daemon updates.</p>
        ) : (
          <>
            <div className="kv-label">Sprites in use</div>
            <div className="system-quota-big">{`${quota.in_use} of ${quota.limit}`}</div>
            {quota.in_use >= quota.limit ? (
              <p className="err">
                Quota full. New environments and sessions will fail until a sprite finishes or is
                reaped (Sessions page).
              </p>
            ) : quota.limit > 1 && quota.in_use === quota.limit - 1 ? (
              <p className="muted">One sprite slot remains open.</p>
            ) : null}
            {!quota.holders.length ? (
              <p className="muted small">No sprites are in use right now.</p>
            ) : (
              quota.holders.map((holder, idx) => (
                <div key={`${holder.name}:${idx}`} className="call">
                  <span className="tool mono">{holder.name}</span>
                  {holder.session_id ? (
                    <span className="meta">
                      {"  · session "}
                      <a
                        className="mono"
                        href={`/sessions/${encodeURIComponent(holder.session_id)}`}
                        title={holder.session_id}
                      >
                        {`${holder.session_id.slice(0, 8)}…`}
                      </a>
                    </span>
                  ) : null}
                </div>
              ))
            )}
          </>
        )}
      </div>
    </section>
  );
}

export interface SystemOverviewPageProps {
  refreshTick: number;
  onDlqCountChange: (count: number) => void;
}

export function SystemOverviewPage({ refreshTick, onDlqCountChange }: SystemOverviewPageProps) {
  const load = useSystemPayload("CAC: System overview", refreshTick, (res) => {
    onDlqCountChange(Array.isArray(res?.dlq) ? res.dlq.length : 0);
  });
  const { sys } = load;
  if (sys === null) return <SystemLoading {...load} />;

  const dlq = sys.dlq || [];
  const overviewCards: Array<[string, string]> = [];
  if (sys.version) overviewCards.push(["Version", `v${sys.version}`]);
  if (sys.broker) {
    overviewCards.push([
      "Broker",
      sys.broker === "cloudflare-queues" ? "Cloudflare Queues" : "Local SQLite",
    ]);
  }
  if (typeof sys.uptime_ms === "number") {
    overviewCards.push(["Uptime", formatDuration(sys.uptime_ms) || "0ms"]);
  }
  if (typeof sys.sse_clients === "number") {
    overviewCards.push(["Live streams", String(sys.sse_clients)]);
  }
  if (sys.counts) {
    overviewCards.push([
      "Live sessions",
      `${sys.counts.sessions_live} / ${sys.counts.sessions_total}`,
    ]);
    overviewCards.push(["Waiting sessions", String(sys.counts.sessions_waiting)]);
    overviewCards.push(["Pending approvals", String(sys.counts.environments_pending_approval)]);
  }
  overviewCards.push(["Dead letters", String(dlq.length)]);
  const hasProviders = Array.isArray(sys.providers) && sys.providers.length > 0;
  const showCards = Boolean(sys.version || sys.broker || sys.counts);

  return (
    <>
      <section className="system-panel">
        <h2>System overview</h2>
        <div className="body">
          {showCards && (
            <div className="stats-grid">
              {overviewCards.map(([label, val]) => (
                <div key={label} className="kv-card">
                  <div className="kv-label">{label}</div>
                  <div className="kv-val mono">{val}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <SpriteQuotaPanel quota={sys.sprites_quota} />

      {hasProviders && (
        <section className="system-panel">
          <h2>Compute providers</h2>
          <div className="body">
            {sys.providers!.map((p) => (
              <div key={p.name} className="call">
                <span className="tool">{p.name}</span>
                {"  "}
                <span className={`badge ${p.available ? "st-running" : "st-stopped"}`}>
                  {p.available ? "available" : "unavailable"}
                </span>
                {p.reason && <span className="meta">{`  · ${p.reason}`}</span>}
              </div>
            ))}
          </div>
        </section>
      )}

    </>
  );
}

export interface SystemStoragePageProps {
  refreshTick: number;
}

export function SystemStoragePage({ refreshTick }: SystemStoragePageProps) {
  const load = useSystemPayload("CAC: System storage", refreshTick);
  const { sys } = load;
  if (sys === null) return <SystemLoading {...load} />;

  const storage = sys.storage;
  const budget = storage?.tenant_event_budget_bytes ?? null;

  if (!storage) {
    return (
      <section className="system-panel">
        <h2>System storage</h2>
        <div className="body">
          <p className="muted">Storage numbers are unavailable until the daemon updates.</p>
        </div>
      </section>
    );
  }

  const rows: Array<[string, number | null | undefined]> = [
    ["Database bytes", storage.database.bytes],
    ["Freelist bytes", storage.database.freelistBytes],
  ];
  if (storage.files) {
    rows.push(["events.db file", storage.files.eventsDbBytes]);
    rows.push(["events.db-wal file", storage.files.eventsDbWalBytes]);
  }
  rows.push(["Volume free", storage.dataDirFreeBytes]);

  return (
    <>
      <section className="system-panel">
        <h2>System storage</h2>
        <div className="body">
          <h3 className="sys-subhead">Per-tenant event log</h3>
          {!storage.tenants.length ? (
            <p className="muted small">No tenant event data yet.</p>
          ) : (
            <table className="system-table">
              <thead>
                <tr>
                  <th>Tenant</th>
                  <th className="system-num">Events</th>
                  <th className="system-num">Payload bytes</th>
                </tr>
              </thead>
              <tbody>
                {storage.tenants.map((t) => (
                  <tr key={t.tenantId}>
                    <td className="mono" title={t.tenantId}>
                      {t.tenantId.length > 12 ? `${t.tenantId.slice(0, 12)}…` : t.tenantId}
                    </td>
                    <td className="system-num mono">{t.events}</td>
                    <td className="system-num mono">{formatBytes(t.payloadBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>

      <section className="system-panel">
        <h2>Database and files</h2>
        <div className="body">
          {rows.map(([label, value]) => (
            <div key={label} className="system-row">
              <span className="system-row-label">{label}</span>
              <span className="system-row-value mono">{formatBytes(value)}</span>
            </div>
          ))}
        </div>
      </section>

      <section className="system-panel">
        <h2>Event budget</h2>
        <div className="body">
          {typeof budget === "number" ? (
            <div className="system-row">
              <span className="system-row-label">Tenant event budget</span>
              <span className="system-row-value mono">{`${formatBytes(budget)} per tenant`}</span>
            </div>
          ) : (
            <p className="muted">
              No per-tenant event budget is set. Set <span className="mono">CAC_TENANT_EVENT_BUDGET_BYTES</span>{" "}
              or <span className="mono">storage.tenantEventBudgetBytes</span> in cac.json to cap
              stored event payload bytes per tenant.
            </p>
          )}
        </div>
      </section>
    </>
  );
}

const HOOKS_PAGE_SIZE = 50;

function wakeRecordKey(record: SystemWakeRecord): string {
  return typeof record.id === "number"
    ? `id:${record.id}`
    : `${record.session_id}:${record.event_seq}:${record.condition}`;
}

function buildWakePath(scope: "pending" | "delivered" | "all", limit: number, offset: number): string {
  return `/api/wake?scope=${scope}&limit=${limit}&offset=${offset}`;
}

interface WakePageData {
  records: SystemWakeRecord[];
  total: number;
  pendingTotal: number;
  deliveredTotal: number;
}

/** Display order for a legacy bare array: pending first, newest first within each group. */
function sortWakeRecords(records: readonly SystemWakeRecord[]): SystemWakeRecord[] {
  return [...records].sort((a, b) => {
    if (a.delivered !== b.delivered) return a.delivered ? 1 : -1;
    const ta = Date.parse(a.created_at || "");
    const tb = Date.parse(b.created_at || "");
    const va = Number.isNaN(ta) ? -Infinity : ta;
    const vb = Number.isNaN(tb) ? -Infinity : tb;
    if (vb !== va) return vb - va;
    return (b.id ?? 0) - (a.id ?? 0);
  });
}

function dedupeWakeRecordsByKey(records: readonly SystemWakeRecord[]): SystemWakeRecord[] {
  const seen = new Set<string>();
  const out: SystemWakeRecord[] = [];
  for (const record of records) {
    if (!record || typeof record.session_id !== "string") continue;
    const key = wakeRecordKey(record);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
  }
  return out;
}

/**
 * Normalize a paged wake envelope, tolerating a legacy bare array
 * from a daemon that predates ENC-1010 (it ignores the paging params
 * and answers the pending feed): the array reads as one fully loaded
 * page in display order, with totals derived from it, so the page
 * keeps working before the deploy.
 */
function normalizeWakeResponse(data: unknown): WakePageData {
  if (Array.isArray(data)) {
    const records = dedupeWakeRecordsByKey(sortWakeRecords(data as SystemWakeRecord[]));
    const pendingTotal = records.filter((r) => !r.delivered).length;
    return { records, total: records.length, pendingTotal, deliveredTotal: records.length - pendingTotal };
  }
  const body = (data ?? {}) as Partial<WakePagedResponse>;
  const records = Array.isArray(body.records) ? body.records : [];
  const pendingTotal =
    typeof body.pending_total === "number" ? body.pending_total : records.filter((r) => !r.delivered).length;
  const deliveredTotal =
    typeof body.delivered_total === "number" ? body.delivered_total : records.filter((r) => r.delivered).length;
  return {
    records,
    total: typeof body.total === "number" ? body.total : records.length,
    pendingTotal,
    deliveredTotal,
  };
}

export interface SystemHooksPageProps {
  refreshTick: number;
}

export function SystemHooksPage({ refreshTick }: SystemHooksPageProps) {
  const { showToast } = useDashboardActions();
  const [records, setRecords] = useState<SystemWakeRecord[] | null>(null);
  // ENC-1010 envelope totals: exact scope counts, never page-derived.
  const [total, setTotal] = useState(0);
  const [pendingTotal, setPendingTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sys, setSys] = useState<SystemPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [markingIds, setMarkingIds] = useState<number[]>([]);
  const [markingAll, setMarkingAll] = useState(false);
  const reqSeqRef = useRef(0);
  const loadedCountRef = useRef(0);

  useEffect(() => {
    loadedCountRef.current = records?.length ?? 0;
  }, [records]);

  // Wake rows come from one paged scope=all fetch (pending group
  // first, then delivered, newest first inside each group, server
  // side). /api/system still answers the webhook panel only; its
  // wakes.recent no longer feeds this list.
  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    const limit = Math.max(HOOKS_PAGE_SIZE, loadedCountRef.current);
    const [wakeResult, sysResult] = await Promise.allSettled([
      api<unknown>(buildWakePath("all", limit, 0)),
      api<SystemPayload>("/api/system"),
    ]);
    if (seq !== reqSeqRef.current) return;
    const payload = sysResult.status === "fulfilled" ? sysResult.value : null;
    const data =
      wakeResult.status === "fulfilled"
        ? normalizeWakeResponse(wakeResult.value)
        : payload
          ? normalizeWakeResponse(payload.wakes?.recent ?? [])
          : null;
    if (data === null) {
      const failed =
        wakeResult.status === "rejected"
          ? wakeResult.reason
          : sysResult.status === "rejected"
            ? sysResult.reason
            : new Error("wake feed unavailable");
      setLoadError(failed instanceof Error ? failed.message : String(failed));
      return;
    }
    setRecords(data.records);
    setTotal(data.total);
    setPendingTotal(data.pendingTotal);
    setSys(payload);
    setLoadError(null);
  }, []);

  useEffect(() => {
    document.title = "CAC: System hooks";
    void load();
  }, [refreshTick, load]);

  const loadMore = async () => {
    if (loadingMore || records === null || records.length >= total) return;
    setLoadingMore(true);
    try {
      const data = normalizeWakeResponse(
        await api<unknown>(buildWakePath("all", HOOKS_PAGE_SIZE, records.length)),
      );
      setRecords((prev) => dedupeWakeRecordsByKey([...(prev ?? []), ...data.records]));
      setTotal(data.total);
      setPendingTotal(data.pendingTotal);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Load more failed (${msg}). Try again.`, "err");
    } finally {
      setLoadingMore(false);
    }
  };

  const markDelivered = async (id: number) => {
    if (markingIds.includes(id) || markingAll) return;
    setMarkingIds((prev) => [...prev, id]);
    try {
      await api(`/api/wake/${id}/delivered`, { method: "POST" });
      showToast("Marked delivered.", "ok");
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Mark delivered failed (${msg}). Try again.`, "err");
    } finally {
      setMarkingIds((prev) => prev.filter((m) => m !== id));
      await load();
    }
  };

  const markAllDelivered = async () => {
    if (markingAll) return;
    setMarkingAll(true);
    let marked = 0;
    let failed = 0;
    try {
      // Drain loop (ENC-1010): refetch the head pending page after
      // each batch until none remain, a fetch or mark fails, or the
      // safety bound stops an unbounded feed. A failed batch still
      // attempts its remaining records before stopping, so the
      // aggregate counts cover the whole last page.
      for (let page = 0; page < 100; page += 1) {
        let data: WakePageData;
        try {
          data = normalizeWakeResponse(
            await api<unknown>(buildWakePath("pending", HOOKS_PAGE_SIZE, 0)),
          );
        } catch {
          failed += 1;
          break;
        }
        const ids = data.records
          .filter((r) => !r.delivered && typeof r.id === "number")
          .map((r) => r.id as number);
        if (data.pendingTotal === 0 || ids.length === 0) break;
        let pageFailed = false;
        for (const id of ids) {
          try {
            await api(`/api/wake/${id}/delivered`, { method: "POST" });
            marked += 1;
          } catch {
            failed += 1;
            pageFailed = true;
          }
        }
        if (pageFailed) break;
      }
      if (failed === 0 && marked > 0) {
        showToast(`Marked ${marked} delivered.`, "ok");
      } else if (marked > 0) {
        showToast(`Marked ${marked} delivered. ${failed} could not be marked delivered.`, "err");
      } else {
        showToast("No wake records could be marked delivered.", "err");
      }
    } finally {
      setMarkingAll(false);
      await load();
    }
  };

  if (records === null && sys === null) {
    if (loadError) {
      return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
    }
    return <p className="muted">Loading...</p>;
  }

  const allRecords = records ?? [];
  const shown = allRecords;
  const webhook = sys?.webhook;

  return (
    <>
      <section className="system-panel">
        <h2>Hooks</h2>
        <div className="body">
          {allRecords.length === 0 ? (
            <p className="muted">No wake records yet.</p>
          ) : (
            <>
              <div className="hooks-head">
                <span className="muted small">
                  {`${pendingTotal} pending, ${total} total`}
                </span>
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  disabled={markingAll || pendingTotal === 0}
                  onClick={() => void markAllDelivered()}
                >
                  Mark all delivered
                </button>
              </div>
              {pendingTotal === 0 ? (
                <p className="muted small">All wake records have been delivered.</p>
              ) : null}
              <table className="system-table">
                <thead>
                  <tr>
                    <th>Condition</th>
                    <th>Session</th>
                    <th>Age</th>
                    <th>Status</th>
                    <th aria-label="Action" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((record) => (
                    <tr key={wakeRecordKey(record)}>
                      <td>{wakeConditionLabel(record.condition)}</td>
                      <td>
                        <a
                          className="mono"
                          href={`/sessions/${encodeURIComponent(record.session_id)}`}
                          title={record.session_id}
                        >
                          {`${String(record.session_id).slice(0, 8)}…`}
                        </a>
                      </td>
                      <td>
                        <TimeDisplay iso={record.created_at} includeRelative />
                      </td>
                      <td>
                        <span className={`badge ${record.delivered ? "st-done" : "st-waiting"}`}>
                          {record.delivered ? "delivered" : "pending"}
                        </span>
                      </td>
                      <td className="system-num">
                        {!record.delivered && typeof record.id === "number" ? (
                          <button
                            type="button"
                            className="btn-ghost btn-sm"
                            disabled={
                              markingAll ||
                              markingIds.includes(record.id)
                            }
                            onClick={() => void markDelivered(record.id as number)}
                          >
                            Mark delivered
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {allRecords.length < total ? (
                <>
                  <p className="muted small">
                    {`Showing ${allRecords.length} of ${total} wake records.`}
                  </p>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? "Loading..." : "Load more"}
                  </button>
                </>
              ) : null}
            </>
          )}
        </div>
      </section>

      <section className="system-panel">
        <h2>Outgoing webhook</h2>
        <div className="body">
          {webhook === undefined ? (
            <p className="muted">Webhook status is unavailable right now.</p>
          ) : webhook.configured ? (
            <p>Webhook outgoing: configured.</p>
          ) : (
            <p className="muted">
              No outgoing webhook configured. Wake records wait here until collected or marked
              delivered.
            </p>
          )}
        </div>
      </section>
    </>
  );
}
