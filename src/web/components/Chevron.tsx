/** Shared 14x14 disclosure chevron (ENC-1014): one definition for the
 * sessions-table expand buttons and the diff file toggles. Rotation on
 * [aria-expanded="true"] is handled by the caller's CSS classes. */
export function Chevron({ className }: { className: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M6 3.5L10.5 8L6 12.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
