import { formatBytes } from "../../dashboard-format.js";
import { SystemLoading, useSystemPayload } from "./system-shared.js";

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
