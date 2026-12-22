import { CopyButton } from "./CopyButton.js";

export function shortSha(sha: string | null | undefined): string {
  return sha ? String(sha).slice(0, 12) : "";
}

export interface ShaWithCopyProps {
  sha: string | null | undefined;
  /** Visible copy-button label; sites keep their own wording ("Copy" vs "Copy SHA"). */
  copyLabel?: string;
  /** Accessible name for the copy button, when the visible label alone is ambiguous. */
  ariaLabel?: string;
  valueClassName?: string;
  /** Sites whose truncated SHA already renders elsewhere (ScriptBlock) pass false. */
  showValue?: boolean;
}

/**
 * Truncated SHA-256 (full value in title) paired with its copy button.
 * The one place the truncated-value-plus-copy wiring lives, so every site
 * shares the same title and copy behavior.
 */
export function ShaWithCopy({
  sha,
  copyLabel = "Copy",
  ariaLabel,
  valueClassName = "mono small",
  showValue = true,
}: ShaWithCopyProps) {
  return (
    <>
      {showValue && (
        <span className={valueClassName} title={sha || undefined}>
          {shortSha(sha)}
        </span>
      )}
      {sha && (
        <CopyButton text={sha} label={copyLabel} ariaLabel={ariaLabel} title={sha} />
      )}
    </>
  );
}
