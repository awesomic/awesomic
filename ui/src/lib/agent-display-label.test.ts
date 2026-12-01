import { expect, test } from "bun:test";
import { agentDisplayLabel } from "./agent-display-label";

test("agent names read as product names, not wire ids", () => {
  expect(agentDisplayLabel({ provider: "codex", model: "gpt-6.1-terra" })).toBe("Codex · GPT-6.1 Terra");
  expect(agentDisplayLabel({ provider: "claude", model: "some-future-model" })).toBe("Claude Code · some-future-model");
  expect(agentDisplayLabel({ provider: "claude", model: "" })).toBe("Claude Code");
});
