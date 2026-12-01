// Not in the open-source edition. Private source: same path.
// Nothing to reconcile without Cursor issuers.

export type CursorIssuerReconciler = any;

export function createCursorIssuerReconciler(..._args: unknown[]) {
  return { reconcileStartup: async (): Promise<void> => {}, start(): void {}, stop: async (): Promise<void> => {} };
}
