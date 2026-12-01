// Not in the open-source edition. Private source: same path.
// Built at worker boot; only a DigitalOcean turn would report a runner as unreachable.

export function createRunnerUnreachableWriteBack(..._args: unknown[]) {
  return async function reportRunnerUnreachable(..._reportArgs: unknown[]): Promise<void> {};
}
