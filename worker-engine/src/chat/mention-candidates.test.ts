import { expect, test } from "bun:test";
import { agentMatchesMention } from "./mention-candidates.ts";

const opus = { provider: "claude", id: "claude-opus-5-5", displayName: "Opus 5.5" } as const;
const terra = { provider: "codex", id: "gpt-5.6-terra", displayName: "GPT-5.6 Terra" } as const;

test("@agent lists every agent, the way the composer hint says", () => {
  expect(agentMatchesMention(opus, "agent")).toBe(true);
  expect(agentMatchesMention(terra, "ag")).toBe(true);
});

test("@claude and @Claude Code words match the provider, names match the model", () => {
  expect(agentMatchesMention(opus, "claude")).toBe(true);
  expect(agentMatchesMention(opus, "Claude")).toBe(true);
  expect(agentMatchesMention(terra, "claude")).toBe(false);
  expect(agentMatchesMention(opus, "opus")).toBe(true);
  expect(agentMatchesMention(terra, "terra")).toBe(true);
  expect(agentMatchesMention(terra, "gpt-5.6")).toBe(true);
  expect(agentMatchesMention(terra, "daria")).toBe(false);
});

test("an empty query lists everyone", () => {
  expect(agentMatchesMention(terra, "")).toBe(true);
});
