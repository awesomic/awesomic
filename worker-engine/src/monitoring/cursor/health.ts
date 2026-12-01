// Not in the open-source edition. Private source: same path.
// No runtime servers here: only the Vercel flag can make a turn isolated, as in the private check.

export async function isTurnIsolated(
  _pool: unknown,
  input: { projectId: string | null; useVercelSandbox: boolean },
): Promise<boolean> {
  return input.useVercelSandbox;
}

export async function isCursorExecutionSuppressed(..._args: unknown[]): Promise<boolean> {
  return false;
}

/** Only Cursor child turns record observations; none run here. */
export async function recordCursorChildExecutionObservation(..._args: any[]): Promise<void> {}
