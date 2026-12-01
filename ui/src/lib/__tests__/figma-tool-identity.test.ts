import { describe, expect, test } from "bun:test";
import { figmaConnectedIdentity } from "../figma-tool-identity";

describe("figmaConnectedIdentity", () => {
  test("prefers stored connected labels from JSONB snake_case settings", () => {
    expect(figmaConnectedIdentity({ connected_by_label: "@designer", figma_user_handle: "fallback" })).toBe(
      "@designer",
    );
  });

  test("supports camelCase settings from converted or test payloads", () => {
    expect(figmaConnectedIdentity({ connectedByLabel: "@designer" })).toBe("@designer");
  });

  test("normalizes Figma handles and falls back to user id", () => {
    expect(figmaConnectedIdentity({ figma_user_handle: "designer" })).toBe("@designer");
    expect(figmaConnectedIdentity({ figma_user_id: "figma-user-1" })).toBe("figma-user-1");
  });
});
