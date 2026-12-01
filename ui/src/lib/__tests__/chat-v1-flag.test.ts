import { describe, expect, test } from "bun:test";
import { isChatV1Enabled } from "../chat-v1";

describe("isChatV1Enabled", () => {
  test("reads the camelCased flag the auth wire delivers", () => {
    expect(isChatV1Enabled({ featureFlags: { chatV1: true } })).toBe(true);
  });
  test("reads the raw snake_case flag", () => {
    expect(isChatV1Enabled({ feature_flags: { chat_v1: true } })).toBe(true);
  });
  test("stays off when absent or false", () => {
    expect(isChatV1Enabled({ featureFlags: { chatV1: false } })).toBe(false);
    expect(isChatV1Enabled({ featureFlags: {} })).toBe(false);
    expect(isChatV1Enabled(null)).toBe(false);
  });
});
