import { formatEventTimestamp, formatListTimestamp, formatTimestamp } from "../../dashboard-format.js";
import { useNow } from "../context.js";

export interface TimeDisplayProps {
  iso: string | null | undefined;
  includeRelative?: boolean;
  className?: string;
}

export function TimeDisplay({ iso, includeRelative = false, className }: TimeDisplayProps) {
  const now = useNow();
  if (!iso) {
    return <span className={className || "muted"}>-</span>;
  }
  const fmt = formatTimestamp(iso, { includeRelative, ...(now ? { now } : {}) });
  return (
    <time
      dateTime={iso}
      title={fmt.title}
      className={className}
      data-rel={includeRelative ? "1" : undefined}
    >
      {fmt.text}
    </time>
  );
}

export function ListTimestamp({ iso, className }: { iso: string; className?: string }) {
  const now = useNow();
  return (
    <time dateTime={iso} title={iso} className={className}>
      {formatListTimestamp(iso, now || undefined)}
    </time>
  );
}

export function EventTimestamp({ iso, className }: { iso: string; className?: string }) {
  const now = useNow();
  return (
    <time dateTime={iso} title={iso} className={className}>
      {formatEventTimestamp(iso, now || undefined)}
    </time>
  );
}
