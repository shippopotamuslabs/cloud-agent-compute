import { useEffect, useState } from "react";
import { formatCostMicros, formatLocalTime, formatMinutes } from "../../dashboard-format.js";
import { api } from "../api.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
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
            {!usage.byProvider.length && (usage.legacy?.sessions ?? 0) === 0 ? (
              <p className="muted small">No usage in this period yet.</p>
            ) : (
              <table className="system-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th className="system-num">Sessions</th>
                    <th className="system-num">Active minutes</th>
                    <th className="system-num">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.byProvider.map((row) => (
                    <tr key={row.provider}>
                      <td>{row.provider}</td>
                      <td className="system-num mono">{row.sessions}</td>
                      <td className="system-num mono">{formatMinutes(row.activeMs / 60_000)}</td>
                      <td className="system-num mono">{formatCostMicros(row.costMicros, usage.currency)}</td>
                    </tr>
                  ))}
                  {(usage.legacy?.sessions ?? 0) > 0 ? (
                    <tr className="legacy-row">
                      <td>Legacy (pre-metering, wall-clock, not billed)</td>
                      <td className="system-num mono">{usage.legacy.sessions}</td>
                      <td className="system-num mono">{formatMinutes(usage.legacy.minutes)}</td>
                      <td className="system-num mono">{formatCostMicros(usage.legacy.costMicros, usage.currency)}</td>
                    </tr>
                  ) : null}
                </tbody>
                <tfoot>
                  <tr>
                    <td>Total</td>
                    <td className="system-num mono">{usage.totals.sessions}</td>
                    <td className="system-num mono">{formatMinutes(usage.totals.activeMinutes)}</td>
                    <td className="system-num mono">{formatCostMicros(usage.totals.costMicros, usage.currency)}</td>
                  </tr>
                </tfoot>
              </table>
            )}
            <p className="muted small">
              Active minutes count heartbeat-supported execution time, and legacy records show on
              their own line.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

interface GitHubInstallationView {
  installationId: string | null;
  accountLogin: string | null;
  accountId: string | null;
  registeredAt: string | null;
}

/**
 * GitHub connection (ENC-1013): shows the tenant App installation
 * status and the register/unregister controls for the routes in
 * dashboard-github.ts. Plain labels; server errors surface verbatim.
 * The operator tenant is config-only server-side, so its panel shows
 * that answer plainly instead of hiding the section.
 */
function GitHubPanel() {
  const [status, setStatus] = useState<GitHubInstallationView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [installationId, setInstallationId] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmingUnregister, setConfirmingUnregister] = useState(false);

  async function load(isActive: () => boolean = () => true) {
    try {
      const res = await api<GitHubInstallationView>("/api/account/github-installation");
      if (!isActive()) return;
      setStatus(res);
      setLoadError(null);
    } catch (e) {
      if (!isActive()) return;
      setStatus(null);
      setLoadError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    let active = true;
    void load(() => active);
    return () => {
      active = false;
    };
  }, []);

  async function connect() {
    setBusy(true);
    setActionError(null);
    try {
      await api("/api/account/github-installation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ installationId: installationId.trim() }),
      });
      setInstallationId("");
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function unregister() {
    setBusy(true);
    setActionError(null);
    try {
      await api("/api/account/github-installation/unregister", { method: "POST" });
      setConfirmingUnregister(false);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const connected = status?.installationId != null;

  return (
    <section className="system-panel">
      <h2>GitHub</h2>
      <div className="body">
        {loadError ? (
          <p className="muted small">{loadError}</p>
        ) : status === null ? (
          <p className="muted small">Loading...</p>
        ) : connected ? (
          <>
            <p className="muted small">
              {`Connected${status.accountLogin ? ` as ${status.accountLogin}` : ""}. Installation ${status.installationId}.`}
            </p>
            {confirmingUnregister ? (
              <InlineConfirm
                promptText="Disconnects this GitHub App installation. Environments keep their repository binding; new clones and token pulls stop working."
                confirmLabel="Confirm disconnect"
                confirmClassName="btn-danger"
                onCancel={() => setConfirmingUnregister(false)}
                onConfirm={unregister}
              />
            ) : (
              <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => setConfirmingUnregister(true)}>
                Disconnect GitHub
              </button>
            )}
          </>
        ) : (
          <>
            <p className="muted small">GitHub is not connected. Connect the App installation to bind a repository to an environment.</p>
            <label htmlFor="github-installation-id">Installation ID</label>
            <input
              id="github-installation-id"
              type="text"
              inputMode="numeric"
              value={installationId}
              onChange={(e) => setInstallationId(e.target.value)}
            />
            <button type="button" className="btn-ghost btn-sm" disabled={busy || !installationId.trim()} onClick={() => void connect()}>
              Connect GitHub
            </button>
          </>
        )}
        {actionError && <p className="err">{actionError}</p>}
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
      <GitHubPanel />
      <UsagePanel />
    </>
  );
}
