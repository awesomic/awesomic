import { describe, expect, test } from "bun:test";
import {
  projectReasoningPreview,
  REASONING_PREVIEW_MAX_CHARS,
  REASONING_PREVIEW_MAX_LINES,
  REASONING_PREVIEW_RAW_RETENTION_CHARS,
  selectSemanticReasoningPreview,
} from "../reasoning-preview";

describe("projectReasoningPreview", () => {
  test("redacts secrets and invalid controls while preserving infrastructure paths", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nvery-secret\n-----END PRIVATE KEY-----";
    const preview = projectReasoningPreview(
      [
        "Reviewing /Users/example/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx\u0000.",
        "api_key=sk-live-secret-value",
        "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
        pem,
        "/app/worker-engine/artifacts/550e8400-e29b-41d4-a716-446655440000/index.html",
        '`{"api_key":"sk-json-secret","github_token":"ghp-json-secret"}`',
        "Compared,/workspace/secret/file.ts;then;/app/worker-engine/private.ts.",
      ].join("\n"),
    );

    expect(preview.text).toContain("/Users/example/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx.");
    expect(preview.text).toContain("/app/worker-engine/artifacts/550e8400-e29b-41d4-a716-446655440000/index.html");
    expect(preview.text).toContain("/workspace/secret/file.ts");
    expect(preview.text).not.toContain("sk-live-secret-value");
    expect(preview.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(preview.text).not.toContain("very-secret");
    expect(preview.text).not.toContain("sk-json-secret");
    expect(preview.text).not.toContain("ghp-json-secret");
    expect(preview.text).toContain('"api_key":"[REDACTED]"');
    expect(preview.text).toContain('"github_token":"[REDACTED]"');
    expect(preview.text).not.toContain("\u0000");
    expect(preview.redacted).toBe(true);
    expect(preview.truncated).toBe(true);
    expect(preview.omitted.chars).toBe(1);
  });

  test("enforces deterministic line and character budgets with omission metadata", () => {
    const lines = Array.from({ length: REASONING_PREVIEW_MAX_LINES + 8 }, (_, index) => `${index}:${"x".repeat(100)}`);
    const first = projectReasoningPreview(lines.join("\n"));
    const second = projectReasoningPreview(lines.join("\n"));

    expect(first).toEqual(second);
    expect(first.text.length).toBeLessThanOrEqual(REASONING_PREVIEW_MAX_CHARS);
    expect(first.text.split("\n").length).toBeLessThanOrEqual(REASONING_PREVIEW_MAX_LINES);
    expect(first.truncated).toBe(true);
    expect(first.omitted.lines).toBe(8);
    expect(first.omitted.chars).toBeGreaterThan(0);
    expect(first.text).toEndWith("… [truncated]");
  });

  test("treats lone carriage returns as line separators for the hard line budget", () => {
    const preview = projectReasoningPreview(
      Array.from({ length: REASONING_PREVIEW_MAX_LINES + 9 }, (_, index) => `line-${index}`).join("\r"),
    );

    expect(preview.text.split(/\r\n|\r|\n/)).toHaveLength(REASONING_PREVIEW_MAX_LINES);
    expect(preview.text).not.toContain("line-128");
    expect(preview.omitted.lines).toBe(9);
    expect(preview.truncated).toBe(true);
    expect(preview.text).toEndWith("… [truncated]");
  });

  test("redacts escape-aware quoted values without leaking suffixes after escaped quotes", () => {
    const preview = projectReasoningPreview(
      String.raw`Payload: {"api_key":"prefix\\\"SECRET-SUFFIX","github_token":"prefix\\\\SECRET-TAIL"}.`,
    );

    expect(preview.text).toContain('{"api_key":"[REDACTED]","github_token":"[REDACTED]"}');
    expect(preview.text).not.toContain("SECRET-SUFFIX");
    expect(preview.text).not.toContain("SECRET-TAIL");
    expect(preview.redacted).toBe(true);
  });

  test("strips C1 and bidi formatting controls while preserving intended tabs and newlines", () => {
    const preview = projectReasoningPreview("safe\tcolumn\nnext\u0085hidden\u202Etxt\u2066left\u2069.");

    expect(preview.text).toContain("safe\tcolumn\nnext");
    expect(preview.text).not.toMatch(/[\u0080-\u009F\u202A-\u202E\u2066-\u2069]/u);
    expect(preview.omitted.chars).toBe(4);
    expect(preview.truncated).toBe(true);
  });

  test("bounds hostile oversized Markdown before it can reach the renderer", () => {
    const preview = projectReasoningPreview(
      [
        "```html",
        '<img src=x onerror="alert(1)">',
        "```",
        "\u0000api_token=token-that-must-not-render",
        "Inspecting /workspace/ui/src/App.tsx.",
        "x".repeat(80_000),
      ].join("\n"),
    );

    expect(preview.text.length).toBeLessThanOrEqual(REASONING_PREVIEW_MAX_CHARS);
    expect(preview.text.split("\n")).toHaveLength(6);
    expect(preview.text).toContain('<img src=x onerror="alert(1)">');
    expect(preview.text).toContain("/workspace/ui/src/App.tsx.");
    expect(preview.text).not.toContain("token-that-must-not-render");
    expect(preview.text).toContain("/workspace/");
    expect(preview.text).not.toContain("\u0000");
    expect(preview.text).toEndWith("… [truncated]");
    expect(preview).toMatchObject({ truncated: true, redacted: true });
    expect(preview.omitted.chars).toBeGreaterThan(70_000);
  });
});

describe("selectSemanticReasoningPreview", () => {
  test("updates only at sentence, paragraph, or explicit activity boundaries", () => {
    expect(
      selectSemanticReasoningPreview([
        { kind: "fragment", text: "Review" },
        { kind: "fragment", text: "ing slides" },
      ]),
    ).toBeNull();

    expect(
      selectSemanticReasoningPreview([
        { kind: "fragment", text: "Review" },
        { kind: "fragment", text: "ing slides 12–20." },
      ])?.text,
    ).toBe("Reviewing slides 12–20.");

    expect(
      selectSemanticReasoningPreview([
        { kind: "fragment", text: "Tracing the style divergence" },
        { kind: "activity_boundary" },
      ])?.text,
    ).toBe("Tracing the style divergence");
  });

  test("does not let punctuation-only, duplicate, or trailing partial fragments replace narration", () => {
    const preview = selectSemanticReasoningPreview([
      { kind: "fragment", text: "Reviewing the component tree." },
      { kind: "fragment", text: "." },
      { kind: "activity_boundary" },
      { kind: "fragment", text: "Reviewing the component tree." },
      { kind: "activity_boundary" },
      { kind: "fragment", text: "Partial next thou" },
    ]);

    expect(preview?.text).toBe("Reviewing the component tree.");
  });

  test("folds cumulative replay snapshots without duplicating their shared prefix", () => {
    const preview = selectSemanticReasoningPreview([
      { kind: "fragment", text: "Review" },
      { kind: "fragment", text: "Reviewing" },
      { kind: "fragment", text: "Reviewing files." },
    ]);

    expect(preview?.text).toBe("Reviewing files.");
  });

  test("strips committed prefixes from later cumulative semantic snapshots", () => {
    const preview = selectSemanticReasoningPreview([
      { kind: "fragment", text: "First sentence." },
      { kind: "fragment", text: "First sentence. Second" },
      { kind: "fragment", text: "First sentence. Second sentence." },
    ]);

    expect(preview?.text).toBe("Second sentence.");
  });

  test("commits human-legible named transport batches without exposing micro-fragment churn", () => {
    expect(
      selectSemanticReasoningPreview([
        { kind: "fragment", text: "Reviewing slides twelve through twenty and tracing the style divergence" },
        { kind: "transport_batch_boundary" },
      ])?.text,
    ).toBe("Reviewing slides twelve through twenty and tracing the style divergence");

    const fourBatches = ["Reviewing ", "slides ", "carefully ", "now"].flatMap((text) => [
      { kind: "fragment" as const, text },
      { kind: "transport_batch_boundary" as const },
    ]);
    expect(selectSemanticReasoningPreview(fourBatches)?.text).toBe("Reviewing slides carefully now");

    const punctuationReplay = Array.from({ length: 100 }, () => [
      { kind: "fragment" as const, text: "." },
      { kind: "transport_batch_boundary" as const },
    ]).flat();
    expect(selectSemanticReasoningPreview(punctuationReplay)).toBeNull();
  });

  test("keeps adjacent meaningful transport batches from merging into one unreadable phrase", () => {
    const preview = selectSemanticReasoningPreview([
      { kind: "fragment", text: "Inspecting the relevant files" },
      { kind: "transport_batch_boundary" },
      { kind: "fragment", text: "**Inspecting workspace artifacts**\n\nReading `brief.md`." },
      { kind: "transport_batch_boundary" },
    ]);

    expect(preview?.text).toBe("**Inspecting workspace artifacts**\n\nReading `brief.md`.");
  });

  test("bounds boundary-free raw accumulation before projection and keeps the latest narration", () => {
    const preview = selectSemanticReasoningPreview([
      { kind: "fragment", text: "x".repeat(REASONING_PREVIEW_RAW_RETENTION_CHARS + 1_024) },
      { kind: "fragment", text: " Latest bounded narration remains visible" },
      { kind: "activity_boundary" },
    ]);

    expect(preview?.text).toContain("Latest bounded narration remains visible");
    expect(preview?.text.length).toBeLessThanOrEqual(REASONING_PREVIEW_MAX_CHARS);
    expect(preview?.truncated).toBe(true);
  });
});
