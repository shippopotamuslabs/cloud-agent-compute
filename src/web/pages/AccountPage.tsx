import { useEffect, useState } from "react";
import { formatCostMicros, formatLocalTime } from "../../dashboard-format.js";
import { api } from "../api.js";
import type { AccountInfo, UsagePayload } from "../types.js";

export interface AccountPageProps {
  account: AccountInfo | null;
  accountResolved?: boolean;
}

function kindLabel(account: AccountInfo): string {
  return account.kind === "operator" ? "Operator account" : "Tenant account";
}

function entitlementLabel(account: AccountInfo): string {
  if (account.entitlement === "operator") return "Operator access";
  if (account.entitlement === "entitled") return "Entitled";
  if (account.entitlement === "not-entitled") return "Awaiting entitlement";
  return "Entitlement check unavailable";
}

function entitlementLine(account: AccountInfo): string {
  if (account.entitlement === "operator") {
    return "Operator access carries full dashboard access on this deployment.";
  }
  if (account.entitlement === "entitled") {
    return "This account carries entitlement for new sessions.";
  }
  if (account.entitlement === "not-entitled") {
    return "Entitlement approval arrives from the operator. Session creation opens with that approval.";
  }
  return "The entitlement check is unavailable right now. Session creation pauses during the check outage and opens when the check answers again.";
}

function formatMinutes(lifetimeMs: number): string {
  const minutes = lifetimeMs / 60_000;
  const text = minutes.toFixed(1).replace(/\.0$/, "");
  return `${text} min`;
}

function UsagePanel() {
  const [usage, setUsage] = useState<UsagePayload | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const to = new Date();
    const from = new Date(to.getTime() - 30 * 24 * 60 * 60 * 1000);
    const path = `/api/usage?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
    void api<UsagePayload>(path)
      .then((res) => {
        if (!active) return;
        setUsage(res);
        setLoadFailed(false);
      })
      .catch(() => {
        if (!active) return;
        setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  return (
    <section className="system-panel">
      <h2>Usage (last 30 days)</h2>
      <div className="body">
        {usage === null ? (
          loadFailed ? (
            <p className="muted small">Usage is unavailable right now.</p>
          ) : (
            <p className="muted small">Loading...</p>
          )
        ) : (
          <>
            <p className="muted small">
              {`Rate card ${usage.rateCardVersion} · ${formatLocalTime(usage.period.from)} to ${formatLocalTime(usage.period.to)}`}
            </p>
            {!usage.byProvider.length ? (
              <p className="muted small">No usage in this period yet.</p>
            ) : (
              <table className="system-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th className="system-num">Sessions</th>
                    <th className="system-num">Minutes</th>
                    <th className="system-num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.byProvider.map((row) => (
                    <tr key={row.provider}>
                      <td>{row.provider}</td>
                      <td className="system-num mono">{row.sessions}</td>
                      <td className="system-num mono">{formatMinutes(row.lifetimeMs)}</td>
                      <td className="system-num mono">{formatCostMicros(row.costMicros, usage.currency)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Total</td>
                    <td className="system-num mono">{usage.totals.sessions}</td>
                    <td className="system-num mono">{`${usage.totals.minutes.toFixed(1).replace(/\.0$/, "")} min`}</td>
                    <td className="system-num mono">{formatCostMicros(usage.totals.costMicros, usage.currency)}</td>
                  </tr>
                </tfoot>
              </table>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function AccountPage({ account, accountResolved = false }: AccountPageProps) {
  useEffect(() => {
    document.title = "CAC: Account";
  }, []);

  if (account === null) {
    if (!accountResolved) {
      return <p className="muted">Loading...</p>;
    }
    return (
      <p className="err">
        Account details are unavailable right now. Reload to try again. The rest of the dashboard keeps working.
      </p>
    );
  }

  const cards: Array<[string, string]> = [
    ["Tenant ID", account.tenantId],
    ["Account type", kindLabel(account)],
    ["Entitlement", entitlementLabel(account)],
  ];

  return (
    <>
      <section>
        <h2>Account</h2>
        <div className="body">
          <div className="stats-grid">
            {cards.map(([label, val]) => (
              <div key={label} className="kv-card">
                <div className="kv-label">{label}</div>
                <div className="kv-val mono">{val}</div>
              </div>
            ))}
          </div>
          <p className="muted small">{entitlementLine(account)}</p>
          <p>
            <a href="/tokens">Manage MCP tokens</a>
          </p>
        </div>
      </section>
      <UsagePanel />
    </>
  );
}
