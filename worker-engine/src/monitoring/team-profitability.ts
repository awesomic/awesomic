// Not in the open-source edition. Private source: same path.

// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type TeamProfitability = any;
// biome-ignore lint/suspicious/noExplicitAny: hidden type (plan § Code transfer rule 3).
export type TeamProfitabilityRow = any;

/** Inert: a query that returns no rows, so `usage-store.getTeamProfitability` answers `[]`. */
export function buildTeamProfitabilitySql(..._args: unknown[]): { sql: string; params: unknown[] } {
  return { sql: "SELECT NULL WHERE false", params: [] };
}

export function parseTeamProfitabilityRows(_rows: TeamProfitabilityRow[]): TeamProfitability[] {
  return [];
}
