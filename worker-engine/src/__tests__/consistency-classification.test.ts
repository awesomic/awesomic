import { describe, expect, test } from "bun:test";
import { classifyByFolderName } from "@/project-files/folder-heuristic.ts";

describe("§2.3 default folder heuristic", () => {
  test.each([
    ["Logo", "logo", "strict_reuse", "strict_reuse"],
    ["logos", "logo", "strict_reuse", "strict_reuse"],
    ["Fonts", "font", "canonical", "reusable"],
    ["font", "font", "canonical", "reusable"],
    ["Colors", "color_palette", "canonical", "reusable"],
    ["colours", "color_palette", "canonical", "reusable"],
    ["BG Images", "background_image", "reference_only", "reference_only"],
    ["Backgrounds", "background_image", "reference_only", "reference_only"],
    ["Banners", "banner", "reference_only", "reference_only"],
    ["Graphics", "graphic", "inspiration", "ask_first"],
    ["Presentations", "presentation_pdf", "reference_only", "reference_only"],
    ["Decks", "presentation_pdf", "reference_only", "reference_only"],
  ] as const)("classifies '%s' to spec defaults", (folder, cls, auth, policy) => {
    const result = classifyByFolderName(folder);
    expect(result.asset_class).toBe(cls);
    expect(result.authority).toBe(auth);
    expect(result.reuse_policy).toBe(policy);
  });

  test("unknown, null, and injection-like folder names fall back safely", () => {
    expect(classifyByFolderName("Random").asset_class).toBe("other");
    expect(classifyByFolderName(null).asset_class).toBe("other");
    expect(classifyByFolderName("Logo'; DROP TABLE project_files;--").asset_class).toBe("other");
  });
});
