import { useEffect } from "react";
import type { AccountInfo } from "../types.js";

export interface AccountPageProps {
  account: AccountInfo | null;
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

export function AccountPage({ account }: AccountPageProps) {
  useEffect(() => {
    document.title = "CAC: Account";
  }, []);

  if (account === null) {
    return <p className="muted">Loading...</p>;
  }

  const cards: Array<[string, string]> = [
    ["Tenant ID", account.tenantId],
    ["Account type", kindLabel(account)],
    ["Entitlement", entitlementLabel(account)],
  ];

  return (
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
        <p className="muted small">Usage reporting arrives with metering.</p>
        <p>
          <a href="/tokens">Manage MCP tokens</a>
        </p>
      </div>
    </section>
  );
}
