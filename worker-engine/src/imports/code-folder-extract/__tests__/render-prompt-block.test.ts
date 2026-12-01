import { describe, expect, test } from "bun:test";
import type { CodeFolderDesignTokens } from "@/shared/types/code-folder-design-tokens.ts";
import { renderPromptBlock } from "../render-prompt-block.ts";

function tokens(overrides: Partial<CodeFolderDesignTokens> = {}): CodeFolderDesignTokens {
  return {
    source: {
      import_id: "11111111-1111-1111-1111-111111111111",
      label: "test-folder",
      file_count: 0,
      files_scanned: 0,
    },
    colors: [],
    typography: { families: [], scale_px: [], weights: [] },
    spacing_px: [],
    voice_samples: [],
    vocabulary: [],
    layout_hints: {
      max_widths_px: [],
      breakpoints_px: [],
      is_mobile_bound: false,
      has_phone_frame_class: false,
      has_responsive_classes: false,
    },
    framework_signals: {
      react: false,
      react_native: false,
      expo: false,
      next: false,
      vite: false,
      tailwind: false,
      styled_components: false,
      css_modules: false,
    },
    warnings: [],
    catalog: [],
    ...overrides,
  };
}

describe("renderPromptBlock", () => {
  test("opens with reframing header and ends with separator", () => {
    const out = renderPromptBlock(tokens());
    expect(out.startsWith("=".repeat(80))).toBe(true);
    expect(out).toContain("design language extracted");
    expect(out).toContain("THE SPEC");
    expect(out).toContain("THE STYLE");
    // Header has soft line-wrap ("do\nNOT") — match the load-bearing phrase
    // that survives the wrap.
    expect(out).toContain("NOT copy the source app's structure");
    expect(out.endsWith("=".repeat(80))).toBe(true);
  });

  test("colors section ranks usage and lists hex values", () => {
    const out = renderPromptBlock(
      tokens({
        colors: [
          { hex: "#3b82f6", usage_count: 12, sources: ["a.css"] },
          { hex: "#ef4444", usage_count: 5, sources: ["b.css"] },
        ],
      }),
    );
    expect(out).toContain("## Colors (top 2");
    expect(out).toContain("#3b82f6 — used 12×");
    expect(out).toContain("#ef4444 — used 5×");
  });

  test("typography section emits families, scale, weights", () => {
    const out = renderPromptBlock(
      tokens({
        typography: {
          families: [{ family: "Inter", usage_count: 4 }],
          scale_px: [16, 24, 48],
          weights: [400, 700],
        },
      }),
    );
    expect(out).toContain("## Typography");
    expect(out).toContain("Families: Inter");
    expect(out).toContain("Scale (px): 16, 24, 48");
    expect(out).toContain("Weights: 400, 700");
  });

  test("vocabulary section preserves taxonomy", () => {
    const out = renderPromptBlock(tokens({ vocabulary: [{ key: "categories", values: ["now", "next", "later"] }] }));
    expect(out).toContain("## Domain vocabulary");
    expect(out).toContain("categories: now, next, later");
  });

  test("voice samples are wrapped in quotes", () => {
    const out = renderPromptBlock(tokens({ voice_samples: ["What's next?", "Add a task"] }));
    expect(out).toContain("## Voice samples");
    expect(out).toContain('"What\'s next?"');
  });

  test("mobile-bound platform-mismatch warning surfaces at peak position", () => {
    const out = renderPromptBlock(
      tokens({
        warnings: ["Source folder appears mobile-bound — extract tokens only"],
        layout_hints: {
          max_widths_px: [414],
          breakpoints_px: [],
          is_mobile_bound: true,
          has_phone_frame_class: false,
          has_responsive_classes: false,
        },
      }),
    );
    // Warnings appear before the Colors section
    const warnIdx = out.indexOf("⚠ Source folder appears mobile-bound");
    const colorsIdx = out.indexOf("## Colors");
    expect(warnIdx).toBeGreaterThanOrEqual(0);
    expect(colorsIdx).toBeGreaterThan(warnIdx);
  });

  test("source signal describes stack and layout", () => {
    const out = renderPromptBlock(
      tokens({
        framework_signals: {
          react: true,
          react_native: false,
          expo: false,
          next: false,
          vite: true,
          tailwind: true,
          styled_components: false,
          css_modules: false,
        },
        layout_hints: {
          max_widths_px: [414],
          breakpoints_px: [],
          is_mobile_bound: true,
          has_phone_frame_class: false,
          has_responsive_classes: false,
        },
      }),
    );
    expect(out).toContain("Stack: React + Vite + Tailwind");
    expect(out).toContain("max-width 414px");
    expect(out).toContain("mobile-bound");
  });

  test("catalog points users to read_import_file with the import_id", () => {
    const out = renderPromptBlock(
      tokens({
        source: {
          import_id: "abc-123",
          label: "x",
          file_count: 2,
          files_scanned: 2,
        },
        catalog: [
          { path: "src/App.tsx", size_bytes: 1024, category: "entry" },
          { path: "src/store.ts", size_bytes: 512, category: "state" },
        ],
      }),
    );
    expect(out).toContain("## Files in folder");
    expect(out).toContain('"abc-123"');
    expect(out).toContain("src/App.tsx (1KB, entry)");
    expect(out).toContain("src/store.ts (512B, state)");
  });

  test("catalog truncates at 20 with overflow line", () => {
    const catalog = Array.from({ length: 30 }, (_, i) => ({
      path: `f${i}.ts`,
      size_bytes: 100,
      category: "source" as const,
    }));
    const out = renderPromptBlock(tokens({ catalog }));
    expect(out).toContain("… and 10 more");
  });

  test("empty tokens render valid prompt with warnings", () => {
    // Even with nothing extracted, must produce a parseable block, no throws.
    expect(() => renderPromptBlock(tokens())).not.toThrow();
    const out = renderPromptBlock(tokens());
    expect(out).toContain("(no color tokens extracted");
    expect(out).toContain("(no typography tokens extracted");
  });

  test("does NOT include any raw source code", () => {
    const out = renderPromptBlock(
      tokens({
        catalog: [{ path: "src/App.tsx", size_bytes: 1024, category: "entry" }],
      }),
    );
    // Defining property of Solution A: no raw source bytes leak through.
    expect(out).not.toContain("```tsx");
    expect(out).not.toContain("```css");
    expect(out).not.toContain("export function");
    expect(out).not.toContain("import React");
  });
});
