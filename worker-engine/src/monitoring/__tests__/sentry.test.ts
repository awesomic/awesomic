import { describe, expect, test } from "bun:test";
import { resolveSentryConfig } from "../sentry.ts";

describe("resolveSentryConfig", () => {
  test("stays disabled without a DSN", () => {
    expect(resolveSentryConfig({}).enabled).toBe(false);
  });

  test("can be turned off even when a DSN is present", () => {
    const config = resolveSentryConfig({
      SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
      SENTRY_ENABLED: "false",
    });

    expect(config.enabled).toBe(false);
  });

  test("resolves environment and release from deployment env", () => {
    const config = resolveSentryConfig({
      SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
      SENTRY_ENVIRONMENT: "production",
      VERCEL_GIT_COMMIT_SHA: "abc123",
    });

    expect(config.enabled).toBe(true);
    expect(config.environment).toBe("production");
    expect(config.release).toBe("abc123");
  });

  test("bounds sample rates to Sentry's 0..1 range", () => {
    const config = resolveSentryConfig({
      SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
      SENTRY_TRACES_SAMPLE_RATE: "2",
    });

    expect(config.tracesSampleRate).toBe(1);
  });

  test("enables logs and keeps PII off by default", () => {
    const config = resolveSentryConfig({
      SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
    });

    expect(config.enableLogs).toBe(true);
    expect(config.sendDefaultPii).toBe(false);
  });
});
