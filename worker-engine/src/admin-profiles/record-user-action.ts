// Not in the open-source edition. Private source: same path.
// The open-source edition keeps no admin activity profile: nothing is recorded.
export function recordUserAction(_pool: unknown, _actor: unknown, _kind: string): Promise<void> {
  return Promise.resolve();
}
