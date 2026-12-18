import { useCallback, useEffect, useRef, useState } from "react";
import { wakeConditionLabel } from "../../dashboard-format.js";
import { api } from "../api.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { SystemWakeRecord, WakePagedResponse } from "../types.js";
import { SystemLoading, useSystemPayload } from "./system-shared.js";

const HOOKS_PAGE_SIZE = 50;

// Safety bound for the mark-all drain loop in markAllDelivered:
// each iteration refetches one pending page after marking it, so
// 100 pages at HOOKS_PAGE_SIZE covers 5,000 records per mark-all
// action. It is a guard against an unbounded (or failing-to-drain)
// feed, not a correctness requirement: hitting it stops the drain
// and the final reload shows whatever still remains pending.
const MAX_DRAIN_PAGES = 100;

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
    return { records, total: records.length, pendingTotal };
  }
  const body = (data ?? {}) as Partial<WakePagedResponse>;
  const records = Array.isArray(body.records) ? body.records : [];
  const pendingTotal =
    typeof body.pending_total === "number" ? body.pending_total : records.filter((r) => !r.delivered).length;
  return {
    records,
    total: typeof body.total === "number" ? body.total : records.length,
    pendingTotal,
  };
}

export interface SystemHooksPageProps {
  refreshTick: number;
}

export function SystemHooksPage({ refreshTick }: SystemHooksPageProps) {
  const { showToast } = useDashboardActions();
  const [reloadTick, setReloadTick] = useState(0);
  const sysLoad = useSystemPayload("CAC: System hooks", refreshTick, undefined, reloadTick);
  const { sys } = sysLoad;
  const [records, setRecords] = useState<SystemWakeRecord[] | null>(null);
  // ENC-1010 envelope totals: exact scope counts, never page-derived.
  const [total, setTotal] = useState(0);
  const [pendingTotal, setPendingTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [wakeUnavailable, setWakeUnavailable] = useState(false);
  const [markingIds, setMarkingIds] = useState<number[]>([]);
  const [markingAll, setMarkingAll] = useState(false);
  const wakeSeqRef = useRef(0);
  const loadedCountRef = useRef(0);

  useEffect(() => {
    loadedCountRef.current = records?.length ?? 0;
  }, [records]);

  // Wake rows come from one paged scope=all fetch (pending group
  // first, then delivered, newest first inside each group, server
  // side). /api/system still answers the webhook panel and, when the
  // wake feed itself fails, the daemon totals for the header counts.
  const loadWake = useCallback(async () => {
    const seq = ++wakeSeqRef.current;
    const limit = Math.max(HOOKS_PAGE_SIZE, loadedCountRef.current);
    try {
      const res = await api<unknown>(buildWakePath("all", limit, 0));
      if (seq !== wakeSeqRef.current) return;
      const data = normalizeWakeResponse(res);
      setRecords(data.records);
      setTotal(data.total);
      setPendingTotal(data.pendingTotal);
      setWakeError(null);
      setWakeUnavailable(false);
    } catch (e) {
      if (seq !== wakeSeqRef.current) return;
      setWakeError(e instanceof Error ? e.message : String(e));
      setWakeUnavailable(true);
      // records stays as-is (null on a cold load): the render falls
      // back to the recent context carried by /api/system so the
      // page still renders, and header counts prefer the daemon
      // totals while wakeUnavailable is set.
    }
  }, []);

  useEffect(() => {
    void loadWake();
  }, [refreshTick, loadWake]);

  const reload = useCallback(async () => {
    await loadWake();
    setReloadTick((t) => t + 1);
  }, [loadWake]);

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
      await reload();
    }
  };

  const markAllDelivered = async () => {
    if (markingAll || markingIds.length > 0 || wakeUnavailable) return;
    setMarkingAll(true);
    let marked = 0;
    let failed = 0;
    try {
      // Drain loop (ENC-1010): refetch the head pending page after
      // each batch until none remain, a fetch or mark fails, or the
      // safety bound stops an unbounded feed. A failed batch still
      // attempts its remaining records before stopping, so the
      // aggregate counts cover the whole last page.
      for (let page = 0; page < MAX_DRAIN_PAGES; page += 1) {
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
      await reload();
    }
  };

  if (sys === null && records === null) {
    return <SystemLoading sys={null} loadError={sysLoad.loadError ?? wakeError} />;
  }

  const allRecords = records ?? (wakeUnavailable ? normalizeWakeResponse(sys?.wakes?.recent ?? []).records : []);
  const pendingRecords = allRecords.filter((r) => !r.delivered);
  const shown = allRecords;
  const webhook = sys?.webhook;
  // Header counts: exact envelope totals from the paged wake feed.
  // When that feed is unavailable they come from the /api/system
  // daemon totals instead, never the capped recent page.
  const pendingCount =
    wakeUnavailable && sys?.wakes ? sys.wakes.pending : pendingTotal || pendingRecords.length;
  const totalCount = wakeUnavailable && sys?.wakes ? sys.wakes.total : total || allRecords.length;

  return (
    <>
      <section className="system-panel">
        <h2>Hooks</h2>
        <div className="body">
          {wakeError !== null ? (
            <p className="err small">
              Pending wake feed unavailable. Showing recent records only; counts come from the
              daemon totals and Mark all delivered is disabled until the feed loads.
            </p>
          ) : null}
          {allRecords.length === 0 && totalCount === 0 ? (
            <p className="muted">No wake records yet.</p>
          ) : (
            <>
              <div className="hooks-head">
                <span className="muted small">
                  {`${pendingCount} pending, ${totalCount} total`}
                </span>
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  disabled={
                    markingAll ||
                    markingIds.length > 0 ||
                    pendingCount === 0 ||
                    wakeUnavailable
                  }
                  onClick={() => void markAllDelivered()}
                >
                  Mark all delivered
                </button>
              </div>
              {pendingCount === 0 ? (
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
              {allRecords.length < totalCount ? (
                <>
                  <p className="muted small">
                    {`Showing ${allRecords.length} of ${totalCount} wake records.`}
                  </p>
                  <button
                    type="button"
                    className="btn-ghost btn-sm"
                    disabled={loadingMore || wakeUnavailable}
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
