/**
 * Normalise the database value at the project boundary. The migration makes
 * this non-null, but false remains the safe behavior for legacy/mocked rows.
 */
export function parseWorkspaceModelEnabled(raw: unknown): boolean {
  return raw === true;
}
