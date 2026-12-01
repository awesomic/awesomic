// Not in the open-source edition. Private source: same path.
// No native (app) push here: the config is always the switched-off one and the sender answers
// "unconfigured", as the private sender does without OneSignal settings. Web push is unaffected.
import { EditionUnavailableError } from "../ee/edition-unavailable.ts";

export type OneSignalConfig = { enabled: false };
export type OneSignalSender = {
  send(input: unknown): Promise<{
    outcome: "sent" | "failed" | "unconfigured";
    errorCategory: string | null;
    invalidSubscriptionIds: readonly string[];
  }>;
};

export function loadOneSignalConfigFromEnv(_env: Record<string, string | undefined>): OneSignalConfig {
  return { enabled: false };
}

export function createOneSignalSender(_options: {
  config: OneSignalConfig;
  /** `PUBLIC_APP_URL` origin; the private sender adds it to each notification. Unused here. */
  appOrigin?: string;
}): OneSignalSender {
  return {
    async send() {
      return { outcome: "unconfigured", errorCategory: null, invalidSubscriptionIds: [] };
    },
  };
}

/** Only reached with a native token, and this edition stores none. */
export function deriveOneSignalIdempotencyKey(_input: unknown): string {
  throw new EditionUnavailableError("ee-native-push", "deriveOneSignalIdempotencyKey");
}
