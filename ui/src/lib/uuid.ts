/**
 * Canonical UUID shape check, shared by every caller that reads an id from an
 * untrusted surface (URL path, localStorage, query string).
 *
 * Extracted so there is one regex rather than a copy per consumer: a second
 * copy is how one caller ends up accepting an id another rejects.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when `value` is a syntactically valid UUID. Shape only — says nothing about existence. */
export function isUuid(value: string | null | undefined): boolean {
  return typeof value === "string" && UUID_RE.test(value);
}
