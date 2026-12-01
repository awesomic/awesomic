/**
 * The signed-in user reaches Sentry, and sign-out clears them.
 *
 * The clear is the half worth testing. A tab that keeps the previous user
 * attached after sign-out attributes the next person's errors to whoever left,
 * which is worse than reporting nobody: the KPI counts a user as affected who
 * never saw the failure.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as Sentry from "@sentry/react";
import { initSentry, setClientSentryUser } from "../sentry";

let capturedUserIds: Array<string | number | undefined> = [];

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
  const client = Sentry.getClient();
  client?.on("beforeSendEvent", (event) => {
    capturedUserIds.push(event.user?.id);
  });
});

afterAll(async () => {
  await Sentry.flush(1000);
});

beforeEach(() => {
  capturedUserIds = [];
  setClientSentryUser(null);
});

describe("setClientSentryUser", () => {
  it("attaches the signed-in user id to a captured error", async () => {
    setClientSentryUser("user-42");
    Sentry.captureException(new Error("boom"));
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual(["user-42"]);
  });

  it("clears the user on sign-out so the next error carries nobody", async () => {
    setClientSentryUser("user-42");
    setClientSentryUser(null);
    Sentry.captureException(new Error("boom"));
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual([undefined]);
  });

  it("treats an empty id as anonymous rather than pinning a blank user", async () => {
    setClientSentryUser("");
    Sentry.captureException(new Error("boom"));
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual([undefined]);
  });
});
