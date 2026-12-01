// Not in the open-source edition. Private source: same path.
// No Cursor issuers exist here: the store answers as an empty issuer table.

export type CursorIssuerLifecycleQuery = any;

export function createCursorIssuerLifecycleStore(_pool: unknown) {
  return {
    registerSandboxIssuer: async (..._args: unknown[]): Promise<void> => {},
    registerMemoryRefreshIssuer: async (..._args: unknown[]): Promise<void> => {},
    isSandboxIssuerActive: async (..._args: unknown[]): Promise<boolean> => false,
    isMemoryRefreshIssuerActive: async (..._args: unknown[]): Promise<boolean> => false,
    renewIssuer: async (..._args: unknown[]): Promise<boolean> => false,
    closeIssuer: async (..._args: unknown[]): Promise<boolean> => false,
    closeSessionIssuers: async (..._args: unknown[]): Promise<number> => 0,
    reconcileInactiveIssuers: async (): Promise<number> => 0,
  };
}
