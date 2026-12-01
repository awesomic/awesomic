/**
 * Shared validation utilities.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Returns true if the given string is a valid UUID v4 format.
 */
export function isValidUUID(value: string): boolean {
  return UUID_RE.test(value);
}
