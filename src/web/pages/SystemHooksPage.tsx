import { useCallback, useEffect, useRef, useState } from "react";
import { wakeConditionLabel } from "../../dashboard-format.js";
import { api } from "../api.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { SystemWakeRecord } from "../types.js";
import { SystemLoading, useSystemPayload } from "./system-shared.js";

const HOOKS_DISPLAY_CAP = 50;

function wakeRecordKey(record: SystemWakeRecord): string {
  return typeof record.id === "number"
    ? `id:${record.id}`
    : `${record.session_id}:${record.event_seq}:${record.condition}`;
}

/**
 * Merge the pending feed (GET /api/wake, authoritative for pending
 * records) with the recent context from GET /api/system wakes.recent,
 * deduped by record id. Pending records come first; within each group
 * the newest record comes first.
 */
function mergeWakeRecords(
  pending: readonly SystemWakeRecord[],
  recent: readonly SystemWakeRecord[],
): SystemWakeRecord[] {
  const byKey = new Map<string, SystemWakeRecord>();
  for (const record of recent) {
    if (record && typeof record.session_id === "string") byKey.set(wakeRecordKey(record), record);
  }
  for (const record of pending) {
    if (record && typeof record.session_id === "string") byKey.set(wakeRecordKey(record), record);
  }
  return [...byKey.values()].sort((a, b) => {
    if (a.delivered !== b.delivered) return a.delivered ? 1 : -1;
    const ta = Date.parse(a.created_at || "");
    const tb = Date.parse(b.created_at || "");
    const va = Number.isNaN(ta) ? -Infinity : ta;
    const vb = Number.isNaN(tb) ? -Infinity : tb;
    if (vb !== va) return vb - va;
    return (b.id ?? 0) - (a.id ?? 0);
  });
}

export interface SystemHooksPageProps {
  refreshTick: number;
}

export function SystemHooksPage({ refreshTick }: SystemHooksPageProps) {
  const { showToast } = useDashboardActions();
  const [reloadTick, setReloadTick] = useState(0);
  const sysLoad = useSystemPayload("CAC: System hooks", refreshTick, undefined, reloadTick);
  const { sys } = sysLoad;
  const [pending, setPending] = useState<SystemWakeRecord[] | null>(null);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [markingIds, setMarkingIds] = useState<number[]>([]);
  const [markingAll, setMarkingAll] = useState(false);
  const wakeSeqRef = useRef(0);

  const loadWake = useCallback(async () => {
    const seq = ++wakeSeqRef.current;
    try {
      const res = await api<SystemWakeRecord[]>("/api/wake");
      if (seq !== wakeSeqRef.current) return;
      setPending(Array.isArray(res) ? res : []);
      setWakeError(null);
    } catch (e) {
      if (seq !== wakeSeqRef.current) return;
      setWakeError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void loadWake();
  }, [refreshTick, loadWake]);

  const reload = useCallback(async () => {
    await loadWake();
    setReloadTick((t) => t + 1);
  }, [loadWake]);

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

  const wakeFeedUnavailable = pending === null;

  const markAllDelivered = async () => {
    if (markingAll || markingIds.length > 0 || wakeFeedUnavailable) return;
    const ids = mergeWakeRecords(pending ?? [], sys?.wakes?.recent ?? [])
      .filter((r) => !r.delivered && typeof r.id === "number")
      .map((r) => r.id as number);
    if (!ids.length) return;
    setMarkingAll(true);
    let marked = 0;
    let failed = 0;
    try {
      for (const id of ids) {
        try {
          await api(`/api/wake/${id}/delivered`, { method: "POST" });
          marked += 1;
        } catch {
          failed += 1;
        }
      }
      if (failed === 0) {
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

  if (sys === null && pending === null) {
    return <SystemLoading sys={null} loadError={sysLoad.loadError ?? wakeError} />;
  }

  const allRecords = mergeWakeRecords(pending ?? [], sys?.wakes?.recent ?? []);
  const pendingRecords = allRecords.filter((r) => !r.delivered);
  const shown = allRecords.slice(0, HOOKS_DISPLAY_CAP);
  const webhook = sys?.webhook;
  // Header counts come from the daemon totals when the /api/system
  // payload is present: the merged list is capped (recent is the last
  // 25) and understates both numbers once the feed grows past it.
  const pendingCount = sys?.wakes?.pending ?? pendingRecords.length;
  const totalCount = sys?.wakes?.total ?? allRecords.length;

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
                    pendingRecords.length === 0 ||
                    wakeFeedUnavailable
                  }
                  onClick={() => void markAllDelivered()}
                >
                  Mark all delivered
                </button>
              </div>
              {pendingRecords.length === 0 && pendingCount === 0 ? (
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
              {allRecords.length > HOOKS_DISPLAY_CAP ? (
                <p className="muted small">
                  {`Showing ${HOOKS_DISPLAY_CAP} of ${allRecords.length} wake records.`}
                </p>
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
