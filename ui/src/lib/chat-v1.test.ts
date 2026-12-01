import { expect, test } from "bun:test";
import { isChatV1Enabled } from "./chat-v1";

test("chat rollout uses both supported API flag encodings and defaults off", () => {
  expect(isChatV1Enabled(null)).toBe(false);
  expect(isChatV1Enabled({ featureFlags: {} })).toBe(false);
  expect(isChatV1Enabled({ featureFlags: { chat_v1: true } })).toBe(true);
  expect(isChatV1Enabled({ feature_flags: '{"chat_v1":true}' })).toBe(true);
  expect(isChatV1Enabled({ featureFlags: { chat_v1: false } })).toBe(false);
  expect(isChatV1Enabled({ feature_flags: "invalid" })).toBe(false);
});
