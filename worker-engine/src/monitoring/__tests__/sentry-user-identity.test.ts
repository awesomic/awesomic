/**
 * Proof that an Issue filed while handling a request carries the acting user,
 * in the ORDER the routes actually use, and that two overlapping requests do
 * not steal each other's identity.
 *
 * The ordering is the whole point. Routes are wired as
 * `withErrorHandler(withAuth(handler))`: auth resolves the user inside, then a
 * 5xx propagates outward to the error handler, which is where the Issue is
 * filed. An earlier revision of this change wrapped the handler in a scope that
 * both opened and closed inside auth — every Issue then reported `user: null`,
 * because it was captured after that scope had closed. A live worker caught it;
 * a test that captured inside the wrapper would not have. So the test below
 * captures OUTSIDE the user-setting frame, exactly like production.
 *
 * The transport is stubbed so nothing reaches the network, and the client is
 * detached afterwards: `bun test` shares one process, so a client left attached
 * would make every later file do real Sentry work. `initSentry()` is
 * deliberately NOT used — its `initialized` latch has no reset.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as Sentry from "@sentry/bun";
import { setSentryRequestUser, withSentryRequestScope } from "../sentry.ts";

const TEST_DSN = "https://key@example.ingest.sentry.io/1";
let capturedUserIds: Array<string | number | undefined> = [];

beforeAll(() => {
  Sentry.init({
    dsn: TEST_DSN,
    beforeSend: (event) => {
      capturedUserIds.push(event.user?.id);
      return null;
    },
    transport: () => ({ send: async () => ({}), flush: async () => true }),
  });
});

afterAll(async () => {
  await Sentry.flush(1000);
  Sentry.getGlobalScope().setClient(undefined);
  Sentry.getCurrentScope().setClient(undefined);
  Sentry.getIsolationScope().setClient(undefined);
});

beforeEach(() => {
  capturedUserIds = [];
});

/** The production shape: scope outside, user set within, capture on the way out. */
function handleRequest(userId: string | null, work: () => Promise<unknown>): Promise<unknown> {
  return withSentryRequestScope(async () => {
    try {
      setSentryRequestUser(userId);
      return await work();
    } catch (err) {
      Sentry.captureException(err);
      return undefined;
    }
  });
}

describe("request-scoped Sentry identity", () => {
  test("an Issue filed after the handler threw still carries the user", async () => {
    await handleRequest("user-1", async () => {
      throw new Error("boom");
    });
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual(["user-1"]);
  });

  test("files no user for an anonymous caller", async () => {
    await handleRequest(null, async () => {
      throw new Error("boom");
    });
    await handleRequest("", async () => {
      throw new Error("boom");
    });
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual([undefined, undefined]);
  });

  test("keeps each of two overlapping requests on its own user", async () => {
    // The slow request sets its user FIRST and fails LAST, so a shared scope
    // would have been overwritten by the fast one in between.
    await Promise.all([
      handleRequest("user-slow", async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw new Error("slow");
      }),
      handleRequest("user-fast", async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new Error("fast");
      }),
    ]);
    await Sentry.flush(1000);

    expect(capturedUserIds).toEqual(["user-fast", "user-slow"]);
  });

  test("returns the wrapped result and lets a throw propagate unchanged", async () => {
    expect(withSentryRequestScope(() => "value")).toBe("value");
    expect(() =>
      withSentryRequestScope(() => {
        throw new Error("from work");
      }),
    ).toThrow("from work");
  });

  test("still runs the work when no Sentry client is attached", () => {
    const client = Sentry.getClient();
    Sentry.getCurrentScope().setClient(undefined);
    Sentry.getIsolationScope().setClient(undefined);
    Sentry.getGlobalScope().setClient(undefined);
    try {
      let ran = false;
      withSentryRequestScope(() => {
        ran = true;
      });
      setSentryRequestUser("user-1");
      expect(ran).toBe(true);
    } finally {
      if (client) Sentry.getGlobalScope().setClient(client);
    }
  });
});
