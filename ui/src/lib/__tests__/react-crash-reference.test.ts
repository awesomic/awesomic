/**
 * The reference a crash screen shows must name the report that crash sent.
 *
 * Runs against the real SDK, like `sentry-user-identity.test.ts` in the same
 * lane: a `mock.module("@sentry/react")` here would replace the SDK for every
 * other suite in the process.
 */
import { beforeAll, describe, expect, it } from "bun:test";
import * as Sentry from "@sentry/react";
import type { ErrorInfo } from "react";
import { captureReactError, initSentry } from "../sentry";

const sent: Array<{ id: string | undefined; message: string | undefined }> = [];

beforeAll(() => {
  initSentry({
    dsn: "https://key@example.ingest.sentry.io/1",
    environment: "test",
    release: "test",
    enabled: true,
    tracesSampleRate: 0,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    sendDefaultPii: false,
  });
  Sentry.getClient()?.on("beforeSendEvent", (event) => {
    sent.push({ id: event.event_id, message: event.exception?.values?.[0]?.value });
  });
});

const info: ErrorInfo = { componentStack: "\n    at Page" };

describe("captureReactError", () => {
  it("returns the id of the report it just sent, not an earlier one", async () => {
    const earlier = captureReactError(new Error("earlier crash"), info);
    const reference = captureReactError(new Error("this crash"), info);
    await Sentry.flush(100);

    expect(reference).toMatch(/^[0-9a-f]{32}$/);
    expect(reference).not.toBe(earlier);
    expect(sent.find((event) => event.id === reference)?.message).toBe("this crash");
  });
});
