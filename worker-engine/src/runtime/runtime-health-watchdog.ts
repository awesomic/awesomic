// Not in the open-source edition. Private source: same path.
// No runtime servers to watch.

export type RuntimeHealthWatchdog = any;

export function createRuntimeHealthWatchdog(..._args: unknown[]): RuntimeHealthWatchdog {
  return { start(): void {}, stop(): void {} };
}
