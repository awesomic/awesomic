import { describe, expect, test } from "bun:test";
import { buildPublicAgentPreviewUrl, parsePublicAgentPreviewUrl } from "../public-agent-preview-url";

describe("public agent preview URL", () => {
  test("builds a public preview URL for a selected session file", () => {
    expect(
      buildPublicAgentPreviewUrl(
        "https://studio.example.test",
        "2571a015-7a5a-4f6b-a577-1bbbb9914acc",
        "slides/slide-01/index.html",
      ),
    ).toBe(
      "https://studio.example.test/share/agent/2571a015-7a5a-4f6b-a577-1bbbb9914acc/preview?file=slides%2Fslide-01%2Findex.html",
    );
  });

  test("returns null without a selected file", () => {
    expect(buildPublicAgentPreviewUrl("https://studio.example.test", "session-1", null)).toBeNull();
  });
});

describe("parsePublicAgentPreviewUrl", () => {
  test("extracts sessionId and file from an absolute share-preview URL", () => {
    expect(
      parsePublicAgentPreviewUrl(
        "https://studio.example.test/share/agent/182ca974-7a5a-4f6b-a577-1bbbb9914acc/preview?file=index.html",
      ),
    ).toEqual({ sessionId: "182ca974-7a5a-4f6b-a577-1bbbb9914acc", file: "index.html" });
  });

  test("round-trips buildPublicAgentPreviewUrl output (nested + encoded file path)", () => {
    const built = buildPublicAgentPreviewUrl(
      "https://studio.example.test",
      "2571a015-7a5a-4f6b-a577-1bbbb9914acc",
      "slides/slide-01/index.html",
    );
    expect(parsePublicAgentPreviewUrl(built)).toEqual({
      sessionId: "2571a015-7a5a-4f6b-a577-1bbbb9914acc",
      file: "slides/slide-01/index.html",
    });
  });

  test("parses a relative share-preview path", () => {
    expect(parsePublicAgentPreviewUrl("/share/agent/sess-1/preview?file=index.html")).toEqual({
      sessionId: "sess-1",
      file: "index.html",
    });
  });

  test("returns null for non-share-preview URLs", () => {
    expect(parsePublicAgentPreviewUrl("https://studio.example.test/tasks/abc-123?preview=1")).toBeNull();
    expect(
      parsePublicAgentPreviewUrl("https://studio.example.test/api/artifacts/run-1/ui_design/index.html"),
    ).toBeNull();
  });

  test("returns null when the file query param is missing", () => {
    expect(parsePublicAgentPreviewUrl("https://studio.example.test/share/agent/sess-1/preview")).toBeNull();
  });

  test("returns null for empty or invalid input", () => {
    expect(parsePublicAgentPreviewUrl(null)).toBeNull();
    expect(parsePublicAgentPreviewUrl("")).toBeNull();
    expect(parsePublicAgentPreviewUrl("not a url")).toBeNull();
  });
});
