// Session title normalization (ENC-1011): one rule for every creation
// path. Agents pass a short plain-language name at creation; anything
// that is not a usable name becomes null (unnamed), and the dashboard
// falls back to the short session id.

/** Maximum length of a normalized session title, in characters. */
export const SESSION_TITLE_MAX_LENGTH = 80;

// Control characters other than plain space. Each one becomes a space,
// so a newline or tab inside a title reads as a word separator rather
// than surviving into the dashboard.
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/g;

/**
 * Normalize a caller-supplied session title. Undefined, null, and
 * non-string values become null. Control characters become spaces,
 * whitespace runs collapse to one space, and the result is trimmed and
 * truncated to SESSION_TITLE_MAX_LENGTH characters (trimmed again,
 * since truncation can leave a trailing space). Empty after that is
 * null, meaning the session is unnamed.
 */
export function normalizeSessionTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const collapsed = value.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
  const truncated = collapsed.slice(0, SESSION_TITLE_MAX_LENGTH).trim();
  return truncated.length > 0 ? truncated : null;
}
