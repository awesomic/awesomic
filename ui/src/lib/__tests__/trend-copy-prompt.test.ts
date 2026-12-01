import { describe, expect, test } from "bun:test";
import { buildTrendCopyPrompt, extractTrendItemIdFromPrompt, extractTrendRemixReference } from "../trend-copy-prompt";

describe("buildTrendCopyPrompt", () => {
  test("keeps the durable Gallery item id in an editable prompt", () => {
    expect(buildTrendCopyPrompt({ id: "11111111-1111-4111-8111-111111111111", title: "  Editorial launch  " })).toBe(
      "Remix “Editorial launch” from this project.\n/showcase/11111111-1111-4111-8111-111111111111",
    );
  });

  test("recovers the Trend seed from persisted editable prompt text", () => {
    expect(
      extractTrendItemIdFromPrompt(
        "Keep this reference: /showcase/11111111-1111-4111-8111-111111111111\nMake the hero calmer",
      ),
    ).toBe("11111111-1111-4111-8111-111111111111");
    expect(extractTrendItemIdFromPrompt("Use /showcase/not-an-id")).toBeNull();
  });

  test("extracts the project chip while preserving the user's request", () => {
    expect(
      extractTrendRemixReference(
        "Make it blue\n\nRemix “Editorial launch” from this project.\n/showcase/11111111-1111-4111-8111-111111111111",
      ),
    ).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      title: "Editorial launch",
      text: "Make it blue",
    });
  });
});
