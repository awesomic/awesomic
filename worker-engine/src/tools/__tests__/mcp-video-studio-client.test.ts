import { describe, expect, test } from "bun:test";

const SOURCE = await Bun.file(new URL("../mcp-video-studio-client.ts", import.meta.url)).text();

describe("Video Studio sandbox client timeouts", () => {
  test("gives only the canonical blocking generate action the server deadline plus margin", () => {
    expect(SOURCE).toContain("export const CANONICAL_VIDEO_GENERATE_TIMEOUT_MS = 630_000");
    expect(SOURCE).toMatch(
      /action === CANONICAL_VIDEO_GENERATE_TOOL_NAME\s*\? CANONICAL_VIDEO_GENERATE_TIMEOUT_MS\s*: REQUEST_TIMEOUT_MS/,
    );
    expect(SOURCE).toContain("const REQUEST_TIMEOUT_MS = 60_000");
  });
});
