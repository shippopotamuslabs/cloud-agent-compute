import type { ReactNode } from "react";

export interface EmptyStateProps {
  title: string;
  hint?: string;
  action?: ReactNode;
}

/** Centered muted empty block with no border box. */
export function EmptyState({ title, hint, action }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <p className="empty-state-title">{title}</p>
      {hint && <p className="empty-state-hint">{hint}</p>}
      {action && <div className="empty-state-action">{action}</div>}
    </div>
  );
}
