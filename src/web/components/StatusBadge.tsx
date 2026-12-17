export function CuratedBadge() {
  return <span className="tag">Curated</span>;
}

export function StatusBadge({ status }: { status: string | null | undefined }) {
  const key = status || "unknown";
  const label = String(key).replace(/_/g, " ");
  return <span className={`badge st-${key}`}>{label}</span>;
}
