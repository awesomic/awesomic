// Not in the open-source edition. Private source: same path.
// The open-source edition runs no account-facts sweep: start and stop do nothing.
export interface AccountFactsSweepDaemon {
  start(): void;
  stop(): void;
}

export function createAccountFactsSweepDaemon(_deps: { [dep: string]: unknown }): AccountFactsSweepDaemon {
  return { start() {}, stop() {} };
}
