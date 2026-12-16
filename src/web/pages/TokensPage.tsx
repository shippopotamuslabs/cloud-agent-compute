import { useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { CopyButton } from "../components/CopyButton.js";
import { InlineConfirm } from "../components/InlineConfirm.js";
import { TimeDisplay } from "../components/TimeDisplay.js";
import { useDashboardActions } from "../context.js";
import type { McpTokenInfo, MintedMcpTokenInfo } from "../types.js";

export interface TokensPageProps {
  refreshTick: number;
}

function mcpUrl(): string {
  const origin = typeof location !== "undefined" && location.origin ? location.origin : "";
  return `${origin}/mcp`;
}

function harnessSnippet(token: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        cac: {
          url: mcpUrl(),
          headers: { Authorization: `Bearer ${token}` },
        },
      },
    },
    null,
    2,
  );
}

export function TokensPage({ refreshTick }: TokensPageProps) {
  const { showToast, triggerRefresh } = useDashboardActions();
  const [tokens, setTokens] = useState<McpTokenInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [minted, setMinted] = useState<MintedMcpTokenInfo | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    document.title = "CAC: Tokens";
    const seq = ++reqSeqRef.current;
    let active = true;
    void api<{ tokens: McpTokenInfo[] }>("/api/mcp-tokens")
      .then((res) => {
        if (!active || seq !== reqSeqRef.current) return;
        setTokens(Array.isArray(res?.tokens) ? res.tokens : []);
        setLoadError(null);
      })
      .catch((e) => {
        if (!active || seq !== reqSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [refreshTick]);

  const handleCreate = async () => {
    const trimmed = label.trim();
    if (!trimmed || creating) return;
    setCreating(true);
    try {
      const res = await api<MintedMcpTokenInfo>("/api/mcp-tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: trimmed }),
      });
      setMinted(res);
      setLabel("");
      showToast("Token created. Save the token value from this page.", "ok");
      triggerRefresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast(`Token creation failed (${msg}). Try again.`, "err");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (tokenId: string) => {
    await api(`/api/mcp-tokens/${encodeURIComponent(tokenId)}/revoke`, { method: "POST" });
    setRevokingId(null);
    showToast("Token revoked. Connected harnesses present a fresh token on the next request.", "ok");
    triggerRefresh();
  };

  if (loadError && tokens === null) {
    return <p className="err">{`Load failed (${loadError}). Reload to try again.`}</p>;
  }
  if (tokens === null) {
    return <p className="muted">Loading...</p>;
  }

  return (
    <section>
      <h2>MCP tokens</h2>
      <div className="body">
        <p className="muted small">
          {`Endpoint: ${mcpUrl()}. Each token carries your tenant identity on the MCP endpoint. A fresh token shows its value here one time.`}
        </p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreate();
          }}
        >
          <label htmlFor="mcp-token-label">Token label</label>
          <input
            id="mcp-token-label"
            className="search-input"
            type="text"
            maxLength={80}
            placeholder="Laptop harness"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <button type="submit" className="btn-primary" disabled={creating || !label.trim()}>
            Create token
          </button>
        </form>

        {minted && (
          <div className="call">
            <h3 className="sys-subhead">{`New token: ${minted.label}`}</h3>
            <p className="muted small">Save this token value in your harness credential store.</p>
            <div className="mono">{minted.token}</div>
            <CopyButton text={minted.token} label="Copy token" />
            <div className="mono">{`Endpoint: ${mcpUrl()}`}</div>
            <pre className="mono">{harnessSnippet(minted.token)}</pre>
            <CopyButton text={harnessSnippet(minted.token)} label="Copy harness config" />
            <button type="button" className="btn-ghost btn-sm" onClick={() => setMinted(null)}>
              Done
            </button>
          </div>
        )}

        <h3 className="sys-subhead">Your tokens</h3>
        {tokens.length === 0 ? (
          <p className="muted small">Your tokens list is empty. Create a token to connect a harness.</p>
        ) : (
          tokens.map((t) => (
            <div key={t.id} className="call">
              <span className="tool">{t.label}</span>
              {"  "}
              <span className={`badge ${t.revokedAt ? "st-stopped" : "st-running"}`}>
                {t.revokedAt ? "Revoked" : "Active"}
              </span>
              <span className="meta">
                {`  · created `}
                <TimeDisplay iso={t.createdAt} includeRelative />
                {` · last used `}
                {t.lastUsedAt ? <TimeDisplay iso={t.lastUsedAt} includeRelative /> : "First use pending"}
                {t.revokedAt && (
                  <>
                    {` · revoked `}
                    <TimeDisplay iso={t.revokedAt} includeRelative />
                  </>
                )}
              </span>
              {!t.revokedAt &&
                (revokingId === t.id ? (
                  <InlineConfirm
                    promptText={`Revoke ${t.label}? Connected harnesses switch to a fresh token.`}
                    confirmLabel="Revoke token"
                    confirmClassName="btn-primary"
                    onConfirm={() => handleRevoke(t.id)}
                    onCancel={() => setRevokingId(null)}
                  />
                ) : (
                  <button type="button" className="btn-ghost btn-sm" onClick={() => setRevokingId(t.id)}>
                    Revoke
                  </button>
                ))}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
