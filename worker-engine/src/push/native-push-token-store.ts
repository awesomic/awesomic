// Not in the open-source edition. Private source: same path.
// No native (app) push here: no route registers a device token, so every user has none and the
// settlement notifier takes its web-push branch.

export type NativePushTokenStore = {
  listForUser(userId: string): Promise<{ id: string; userId: string; token: string; hidePreview: boolean }[]>;
  removeExact(userId: string, token: string): Promise<void>;
};

export function createNativePushTokenStore(_pool: unknown): NativePushTokenStore {
  return {
    async listForUser() {
      return [];
    },
    async removeExact() {},
  };
}
