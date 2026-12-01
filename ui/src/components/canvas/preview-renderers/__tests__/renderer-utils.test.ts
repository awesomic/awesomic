import { describe, expect, test } from "bun:test";

Object.assign(globalThis, {
  location: { origin: "http://test" },
  localStorage: { getItem: () => "dev-token" },
});

const { buildFileUrl } = await import("../renderer-utils");

describe("buildFileUrl", () => {
  test("adds the preview refresh key and never the stored session token", () => {
    expect(buildFileUrl("session-1", "images/Hero Image.png", 7)).toBe(
      "http://test/api/agent/sessions/session-1/files/images/Hero%20Image.png?k=7",
    );
  });
});
