import { describe, expect, test } from "bun:test";
import type { ErrorEvent } from "@sentry/bun";
import {
  createTurnSecretMask,
  REDACTED_KEYCHAIN_VALUE,
  registerActiveTurnSecretMask,
} from "@/shared/turn-secret-mask.ts";
import { scrubSentryErrorEvent } from "../sentry.ts";

const VALUE = "fake-keychain-value-for-sentry-01";

function event(): ErrorEvent {
  return {
    message: `failed with ${VALUE}`,
    exception: { values: [{ type: "Error", value: `exit 1: KEY=${VALUE}` }] },
    extra: { stderr: [`KEY=${VALUE}`] },
    contexts: { detail: { env: { STRIPE_KEY: VALUE } } },
    breadcrumbs: [{ message: `ran curl -H "Authorization: Bearer ${VALUE}"` }],
  } as unknown as ErrorEvent;
}

describe("scrubSentryErrorEvent — running turns' secrets", () => {
  test("masks a running turn's keychain value in every text field", () => {
    const release = registerActiveTurnSecretMask(
      createTurnSecretMask([{ value: VALUE, replacement: REDACTED_KEYCHAIN_VALUE }]),
    );
    try {
      const scrubbed = JSON.stringify(scrubSentryErrorEvent(event(), {}));
      expect(scrubbed).not.toContain(VALUE);
      expect(scrubbed).toContain(REDACTED_KEYCHAIN_VALUE);
    } finally {
      release();
    }
  });

  test("leaves events alone once the turn has ended", () => {
    expect(JSON.stringify(scrubSentryErrorEvent(event(), {}))).toContain(VALUE);
  });
});
