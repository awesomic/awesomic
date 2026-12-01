import { describe, expect, test } from "bun:test";
import { MAX_CONSECUTIVE_STREAM_FAILURES, resolveStreamFailureOutcome } from "../AgentSessionProvider";

describe("resolveStreamFailureOutcome", () => {
  test("treats every rejected-credential status as terminal on the first failure", () => {
    expect(resolveStreamFailureOutcome({ status: 401, consecutiveFailures: 1 })).toBe("auth_expired");
    expect(resolveStreamFailureOutcome({ status: 403, consecutiveFailures: 1 })).toBe("auth_expired");
    expect(resolveStreamFailureOutcome({ status: 404, consecutiveFailures: 1 })).toBe("chat_ended");
  });

  test("retries an unknown or server-side failure until the budget runs out", () => {
    expect(resolveStreamFailureOutcome({ status: null, consecutiveFailures: 1 })).toBe("retry");
    expect(resolveStreamFailureOutcome({ status: 500, consecutiveFailures: 1 })).toBe("retry");
    expect(
      resolveStreamFailureOutcome({ status: null, consecutiveFailures: MAX_CONSECUTIVE_STREAM_FAILURES - 1 }),
    ).toBe("retry");
    expect(resolveStreamFailureOutcome({ status: null, consecutiveFailures: MAX_CONSECUTIVE_STREAM_FAILURES })).toBe(
      "connection_lost",
    );
  });

  test("never spends the retry budget on a returning foreground tab", () => {
    expect(resolveStreamFailureOutcome({ status: null, consecutiveFailures: 0 })).toBe("retry");
  });
});
