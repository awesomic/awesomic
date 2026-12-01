import { describe, expect, test } from "bun:test";

import { isDeliberateAbortRejection } from "../sentry.ts";

function rejection(type: string, mechanism: string) {
  return { exception: { values: [{ type, mechanism: { type: mechanism } }] } };
}

const productionAbortEvent = {
  exception: {
    values: [
      {
        type: "AbortError",
        value: "signal is aborted without reason",
        mechanism: {
          type: "auto.browser.global_handlers.onunhandledrejection",
          handled: false,
        },
      },
    ],
  },
};

describe("isDeliberateAbortRejection", () => {
  test("drops the production namespaced unhandled AbortError", () => {
    expect(isDeliberateAbortRejection(productionAbortEvent)).toBe(true);
  });

  test("drops an ownerless AbortError left by a cancelled request", () => {
    expect(isDeliberateAbortRejection(rejection("AbortError", "onunhandledrejection"))).toBe(true);
  });

  test("keeps a production ApiError with the same namespaced mechanism", () => {
    const apiErrorEvent = structuredClone(productionAbortEvent);
    apiErrorEvent.exception.values[0].type = "ApiError";
    apiErrorEvent.exception.values[0].value = "timeout exceeded when trying to connect";

    expect(isDeliberateAbortRejection(apiErrorEvent)).toBe(false);
  });

  test("keeps a production AbortError reported by a different mechanism", () => {
    const capturedAbortEvent = structuredClone(productionAbortEvent);
    capturedAbortEvent.exception.values[0].mechanism.type = "auto.core.capture_console";

    expect(isDeliberateAbortRejection(capturedAbortEvent)).toBe(false);
  });

  test("keeps a multi-value production exception containing an AbortError", () => {
    const chainedAbortEvent = structuredClone(productionAbortEvent);
    chainedAbortEvent.exception.values.push({
      type: "ApiError",
      value: "timeout exceeded when trying to connect",
      mechanism: {
        type: "auto.browser.global_handlers.onunhandledrejection",
        handled: false,
      },
    });

    expect(isDeliberateAbortRejection(chainedAbortEvent)).toBe(false);
  });

  test("keeps an AbortError that app code caught and reported", () => {
    expect(isDeliberateAbortRejection(rejection("AbortError", "generic"))).toBe(false);
  });

  test("keeps every other unhandled rejection", () => {
    expect(isDeliberateAbortRejection(rejection("TypeError", "onunhandledrejection"))).toBe(false);
  });

  test("keeps a chained error whose abort is only one link", () => {
    expect(
      isDeliberateAbortRejection({
        exception: {
          values: [
            { type: "AbortError", mechanism: { type: "onunhandledrejection" } },
            { type: "TypeError", mechanism: { type: "onunhandledrejection" } },
          ],
        },
      }),
    ).toBe(false);
  });

  test("keeps an event that carries no exception at all", () => {
    expect(isDeliberateAbortRejection({})).toBe(false);
  });
});

/**
 * The stringified shape: the SDK synthesises a plain `Error` whose value is the
 * stringified DOMException and attaches no stacktrace, because the rejection
 * value was already a string when the global handler saw it. Copied from the
 * production payload of SOMIC-PROD-Y (119 events in 7 days).
 */
const stringifiedAbortEvent = {
  exception: {
    values: [
      {
        type: "Error",
        value: "AbortError: The user aborted a request.",
        mechanism: {
          type: "auto.browser.global_handlers.onunhandledrejection",
          handled: false,
        },
      },
    ],
  },
};

describe("isDeliberateAbortRejection — stringified DOMException", () => {
  test("drops the production stringified ownerless abort", () => {
    expect(isDeliberateAbortRejection(stringifiedAbortEvent)).toBe(true);
  });

  test("keeps a real Error that merely mentions an abort but has a throw site", () => {
    const thrownEvent = structuredClone(stringifiedAbortEvent);
    (thrownEvent.exception.values[0] as Record<string, unknown>).stacktrace = {
      frames: [{ filename: "../src/api/client.ts", function: "request" }],
    };

    expect(isDeliberateAbortRejection(thrownEvent)).toBe(false);
  });

  test("keeps a stringified abort that app code caught and reported itself", () => {
    const capturedEvent = structuredClone(stringifiedAbortEvent);
    capturedEvent.exception.values[0].mechanism.type = "generic";

    expect(isDeliberateAbortRejection(capturedEvent)).toBe(false);
  });

  test("keeps an Error whose message only contains the abort name later on", () => {
    const mentionEvent = structuredClone(stringifiedAbortEvent);
    mentionEvent.exception.values[0].value = "Upload failed: AbortError: The user aborted a request.";

    expect(isDeliberateAbortRejection(mentionEvent)).toBe(false);
  });

  test("keeps a stringified error that is not an abort at all", () => {
    const otherEvent = structuredClone(stringifiedAbortEvent);
    otherEvent.exception.values[0].value = "TypeError: Failed to fetch";

    expect(isDeliberateAbortRejection(otherEvent)).toBe(false);
  });
});
