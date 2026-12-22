import { CopyButton } from "./CopyButton.js";
import { ShaWithCopy } from "./ShaWithCopy.js";

export interface ScriptBlockProps {
  labelText: string;
  fullSha?: string | null;
  scriptText: string | null | undefined;
}

export function ScriptBlock({ labelText, fullSha, scriptText }: ScriptBlockProps) {
  const showHeader = Boolean(labelText) || scriptText != null;
  return (
    <div className="env-script-block">
      {showHeader && (
        <div className="code-head">
          <div className="env-script-label" title={fullSha || undefined}>
            {labelText || "Script"}
          </div>
          <div className="row-actions">
            {fullSha && (
              <ShaWithCopy
                sha={fullSha}
                copyLabel="Copy SHA"
                ariaLabel={`Copy full SHA-256 for ${labelText || "script"}`}
                showValue={false}
              />
            )}
            {scriptText != null && <CopyButton text={scriptText} label="Copy script" />}
          </div>
        </div>
      )}
      <pre className="script">{scriptText != null ? scriptText : "No setup script recorded yet."}</pre>
    </div>
  );
}
