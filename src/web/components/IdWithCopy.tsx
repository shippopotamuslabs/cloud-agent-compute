import { shortId } from "../../dashboard-format.js";
import { CopyButton } from "./CopyButton.js";

export interface IdWithCopyProps {
  id: string;
  href?: string;
}

/** Mono short id (full id in title) followed by a Copy button; a link when href is given. */
export function IdWithCopy({ id, href }: IdWithCopyProps) {
  const short = shortId(id);
  return (
    <span className="id-with-copy">
      {href ? (
        <a className="mono small" href={href} title={id}>
          {short}
        </a>
      ) : (
        <span className="mono small" title={id}>
          {short}
        </span>
      )}
      <CopyButton text={id} label="Copy" ariaLabel={`Copy ID ${id}`} />
    </span>
  );
}
