import { describe, expect, test } from "bun:test";
import { PROVIDER_DIRECT_EGRESS_DOMAINS } from "../provider-network-policy.ts";

describe("direct provider egress", () => {
  test("pins the dated Claude and Codex destination inventory", () => {
    expect(PROVIDER_DIRECT_EGRESS_DOMAINS).toEqual({
      claude: ["api.anthropic.com", "statsig.anthropic.com", "sentry.io"],
      codex: ["chatgpt.com", "auth.openai.com", "api.openai.com"],
    });
  });
});
