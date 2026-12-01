// Not in the open-source edition. Private source: same path.
//
// The Marketplace customer migration is not in this edition: it is never configured, so it never
// starts.

export function customerMigrationConfig(_env: Record<string, string | undefined>): null {
  return null;
}

export function startMarketplaceCustomerMigration(..._args: unknown[]): { stop(): Promise<void> } {
  throw new Error("startMarketplaceCustomerMigration is not in the open-source edition");
}
