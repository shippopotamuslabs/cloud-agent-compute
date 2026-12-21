import { shortId } from "../../dashboard-format.js";
import { CopyButton, CopyIcon } from "./CopyButton.js";

export interface IdWithCopyProps {
  id: string;
  href?: string;
  /** Show the full untruncated id instead of the short form. */
  full?: boolean;
  valueClassName?: string;
  copyLabel?: string;
  copyAriaLabel?: string;
  copyClassName?: string;
  /** Render an icon-only copy button. */
  copyIcon?: boolean;
}

/** Mono short id (full id in title) followed by a Copy button; a link when href is given. */
export function IdWithCopy({
  id,
  href,
  full = false,
  valueClassName = "mono small",
  copyLabel = "Copy",
  copyAriaLabel,
  copyClassName,
  copyIcon = false,
}: IdWithCopyProps) {
  const display = full ? id : shortId(id);
  return (
    <span className="id-with-copy">
      {href ? (
        <a className={valueClassName} href={href} title={id}>
          {display}
        </a>
      ) : (
        <span className={valueClassName} title={id}>
          {display}
        </span>
      )}
      <CopyButton
        text={id}
        label={copyLabel}
        ariaLabel={copyAriaLabel ?? `Copy ID ${id}`}
        className={copyClassName}
        icon={copyIcon ? <CopyIcon /> : undefined}
      />
    </span>
  );
}
