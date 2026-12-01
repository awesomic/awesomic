import { describe, expect, test } from "bun:test";
import { DENIED_SCRIPT_URLS, IGNORED_CLIENT_ERRORS, resolveClientSentryConfig } from "../sentry";

describe("resolveClientSentryConfig", () => {
  test("stays disabled without a browser DSN", () => {
    expect(resolveClientSentryConfig({ MODE: "development" }).enabled).toBe(false);
  });

  test("can be turned off even when a DSN is present", () => {
    const config = resolveClientSentryConfig({
      MODE: "production",
      VITE_SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
      VITE_SENTRY_ENABLED: "false",
    });

    expect(config.enabled).toBe(false);
  });

  test("resolves environment, release, logs, and PII settings", () => {
    const config = resolveClientSentryConfig({
      MODE: "production",
      VITE_SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
      VITE_SENTRY_ENVIRONMENT: "production",
      VITE_SENTRY_RELEASE: "abc123",
      VITE_SENTRY_ENABLE_LOGS: "false",
      VITE_SENTRY_SEND_DEFAULT_PII: "true",
    });

    expect(config.enabled).toBe(true);
    expect(config.environment).toBe("production");
    expect(config.release).toBe("abc123");
    expect(config.enableLogs).toBe(false);
    expect(config.sendDefaultPii).toBe(true);
  });

  test("bounds sampling controls to Sentry's 0..1 range", () => {
    const config = resolveClientSentryConfig({
      VITE_SENTRY_DSN: "https://key@example.ingest.sentry.io/1",
      VITE_SENTRY_TRACES_SAMPLE_RATE: "2",
      VITE_SENTRY_REPLAYS_SESSION_SAMPLE_RATE: "-1",
      VITE_SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE: "not-a-number",
    });

    expect(config.tracesSampleRate).toBe(1);
    expect(config.replaysSessionSampleRate).toBe(0);
    expect(config.replaysOnErrorSampleRate).toBe(1);
  });
});

describe("client noise filters", () => {
  const ignored = (text: string) => IGNORED_CLIENT_ERRORS.some((pattern) => pattern.test(text));
  const denied = (url: string) => DENIED_SCRIPT_URLS.some((pattern) => pattern.test(url));

  test("drop the extension and scanner errors seen in production", () => {
    expect(ignored('ObjectMultiplex - orphaned data for stream "metamask-multichain-provider"')).toBe(true);
    expect(
      ignored(
        "Non-Error promise rejection captured with value: Object Not Found Matching Id:1, MethodName:update, ParamCount:4",
      ),
    ).toBe(true);
    expect(ignored("ReferenceError: Can't find variable: EmptyRanges")).toBe(true);
    expect(denied("chrome-extension://abcdef/inpage.js")).toBe(true);
    expect(denied("safari-web-extension://abcdef/content.js")).toBe(true);
    expect(denied("safari-extension://abcdef/content.js")).toBe(true);
  });

  test("keep the app's own failure signals", () => {
    expect(ignored("AbortError: signal timed out")).toBe(false);
    expect(ignored("Failed to fetch dynamically imported module: no response after 30000ms on screen")).toBe(false);
    expect(denied("https://studio.example.com/assets/index-abc.js")).toBe(false);
  });
});
