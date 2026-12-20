import type { ReactNode } from "react";

/**
 * Shared toolbar controls (ENC-1135): one system across Sessions,
 * Environments, and the session Events tab. A filter always reads as
 * funnel + label + chevron with a dot while active. A sort is label +
 * direction arrow only, with no fill. An action is a verb-led button.
 * Counts never bake into button text; they render as CountBadge.
 */

export function FunnelIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M3 5h18l-7 8v5l-4 2v-7L3 5z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ChevronDownIcon() {
  return (
    <svg className="toolbar-filter-chev" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M3.5 6L8 10.5L12.5 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Count as a badge beside a label, never baked into button text (ENC-1142). */
export function CountBadge({ count }: { count: number }) {
  return <span className="count-badge tabular-nums">{count}</span>;
}

export interface ToolbarFilterProps {
  label: string;
  active: boolean;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}

/** Funnel + label + chevron filter button with its menu popover. */
export function ToolbarFilter({ label, active, open, onToggle, children }: ToolbarFilterProps) {
  return (
    <span className="filter-menu-wrap sessions-filter-wrap" data-filter-menu>
      <button
        type="button"
        className={`toolbar-filter-btn${active ? " is-active" : ""}${open ? " is-open" : ""}`}
        aria-label={`Filter by ${label.toLowerCase()}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          onToggle();
        }}
      >
        <FunnelIcon />
        <span>{label}</span>
        <ChevronDownIcon />
        {active && <span className="toolbar-filter-dot" aria-hidden="true" />}
      </button>
      {open && (
        <span className="filter-menu-pop" role="menu" aria-label={`Filter by ${label.toLowerCase()}`}>
          {children}
        </span>
      )}
    </span>
  );
}

export interface FilterMenuItemProps {
  checked: boolean;
  count?: number;
  /** Hide zero-count options the user has not selected (ENC-1135). */
  hideWhenZero?: boolean;
  onChange: () => void;
  children: ReactNode;
}

/** Checkbox row inside a filter menu, with the count as trailing meta. */
export function FilterMenuItem({
  checked,
  count,
  hideWhenZero = false,
  onChange,
  children,
}: FilterMenuItemProps) {
  if (hideWhenZero && count === 0 && !checked) return null;
  return (
    <label className="filter-menu-item">
      <input type="checkbox" checked={checked} onChange={onChange} />
      <span>{children}</span>
      {typeof count === "number" && <span className="filter-menu-count tabular-nums">{count}</span>}
    </label>
  );
}

export interface SortTextButtonProps {
  label: string;
  active: boolean;
  dir: "asc" | "desc";
  ariaLabel: string;
  onClick: () => void;
}

/** Sort control: label + direction arrow only, no fill or border. */
export function SortTextButton({ label, active, dir, ariaLabel, onClick }: SortTextButtonProps) {
  return (
    <button
      type="button"
      className={`toolbar-sort-btn${active ? " is-active" : ""}`}
      aria-pressed={active}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      <span>{label}</span>
      {active && (
        <span className="toolbar-sort-arrow" aria-hidden="true">
          {dir === "asc" ? "↑" : "↓"}
        </span>
      )}
    </button>
  );
}
