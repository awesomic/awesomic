// Not in the open-source edition. Private source: same path.
//
// The support messenger is not in this edition: it is never ready.

const STATE = { ready: false } as const;

export function useSupportMessengerStore<T>(selector: (state: typeof STATE) => T): T {
  return selector(STATE);
}
