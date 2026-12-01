import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { capabilityRow } from "@/agent/model-capabilities/catalog.ts";
import {
  buildClaudeSubscriptionValidationEnv,
  CLAUDE_SUBSCRIPTION_VALIDATION_MODEL,
  validateClaudeSubscriptionSetupToken,
  withClaudeSubscriptionHostLease,
} from "./claude-subscription-validation.ts";

const SETUP_TOKEN = `sk-ant-oat01-${"a".repeat(32)}`;

function queryResult(subtype: "success" | "error_during_execution") {
  return (() => {
    const iterator = {
      async *[Symbol.asyncIterator]() {
        yield { type: "result", subtype } as SDKMessage;
      },
      close() {},
    };
    return iterator;
  }) as never;
}

function queryMessages(...messages: object[]) {
  return (() => ({
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message as SDKMessage;
    },
    close() {},
  })) as never;
}

describe("Claude subscription validation", () => {
  test("uses an isolated allowlisted environment and never inherits worker secrets", () => {
    const previous = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "synthetic-worker-secret";
    try {
      const env = buildClaudeSubscriptionValidationEnv("/tmp/claude-connect", SETUP_TOKEN);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SETUP_TOKEN);
      expect(env.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-connect/.claude");
      expect(JSON.stringify(env)).not.toContain("synthetic-worker-secret");
      expect(env).not.toHaveProperty("DATABASE_URL");
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previous;
    }
  });

  test("accepts only a successful pinned-client validation result", async () => {
    expect(
      await validateClaudeSubscriptionSetupToken({ setup_token: SETUP_TOKEN }, { queryFn: queryResult("success") }),
    ).toBeTrue();
    expect(
      await validateClaudeSubscriptionSetupToken(
        { setup_token: SETUP_TOKEN },
        { queryFn: queryResult("error_during_execution") },
      ),
    ).toBeFalse();
  });

  // The CLI ends a refused-login turn with `subtype: "success", is_error: true`
  // (same shape as thin-stream-parser.test.ts), after an assistant.error.
  test("rejects a token the provider refused even though the result subtype is success", async () => {
    expect(
      await validateClaudeSubscriptionSetupToken(
        { setup_token: SETUP_TOKEN },
        {
          queryFn: queryMessages(
            { type: "assistant", error: "authentication_failed", message: { content: [] } },
            {
              type: "result",
              subtype: "success",
              is_error: true,
              result: "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
            },
          ),
        },
      ),
    ).toBeFalse();
    expect(
      await validateClaudeSubscriptionSetupToken(
        { setup_token: SETUP_TOKEN },
        {
          queryFn: queryMessages({
            type: "result",
            subtype: "success",
            is_error: true,
            result: "API Error: 529 Overloaded",
          }),
        },
      ),
    ).toBeFalse();
  });

  test("accepts a signed-in account that is only at its plan limit", async () => {
    expect(
      await validateClaudeSubscriptionSetupToken(
        { setup_token: SETUP_TOKEN },
        {
          queryFn: queryMessages({
            type: "result",
            subtype: "success",
            is_error: true,
            result: "You've hit your weekly limit · resets Oct 25, 9am",
          }),
        },
      ),
    ).toBeTrue();
  });

  // The result text names no limit, so only the structured member can decide.
  test.each([
    ["rate_limit", true],
    ["billing_error", true],
    ["authentication_failed", false],
  ] as const)("the CLI's structured %s member decides an error result whose text names no limit", async (member, expected) => {
    expect(
      await validateClaudeSubscriptionSetupToken(
        { setup_token: SETUP_TOKEN },
        {
          queryFn: queryMessages(
            { type: "assistant", error: member, message: { content: [] } },
            { type: "result", subtype: "success", is_error: true, result: "API Error: request rejected" },
          ),
        },
      ),
    ).toBe(expected);
  });

  test("validates on a Claude model the catalog still offers", () => {
    const row = capabilityRow(CLAUDE_SUBSCRIPTION_VALIDATION_MODEL);
    expect(row?.provider).toBe("claude");
    expect(row?.selectable).toBeTrue();
  });

  test("holds the host-provider lease for the full validation operation", async () => {
    let released = false;
    let validationFinished = false;
    const validate = withClaudeSubscriptionHostLease(
      async () => {
        expect(released).toBeFalse();
        validationFinished = true;
        return true;
      },
      async () => ({
        async release() {
          released = true;
        },
      }),
    );

    await expect(validate({ setup_token: SETUP_TOKEN })).resolves.toBeTrue();
    expect(validationFinished).toBeTrue();
    expect(released).toBeTrue();
  });

  test("releases the host-provider lease when validation throws", async () => {
    let releases = 0;
    const validate = withClaudeSubscriptionHostLease(
      async () => {
        throw new Error("synthetic validation failure");
      },
      async () => ({
        async release() {
          releases += 1;
        },
      }),
    );

    await expect(validate({ setup_token: SETUP_TOKEN })).rejects.toThrow("synthetic validation failure");
    expect(releases).toBe(1);
  });
});
