// Not in the open-source edition. Private source: same path.
// No sandbox broker here: LLM admission stays undefined, as when the private broker is off.

export type CursorIssuerLifecycleQuery = any;

export function createCursorProxyDeps(..._args: unknown[]) {
  return {
    admitSandboxLlmRequest: undefined,
    admitMemoryRefreshLlmRequest: undefined,
    closeIssuer: async (..._closeArgs: unknown[]): Promise<number> => 0,
  };
}
