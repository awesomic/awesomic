import { describe, expect, test } from "bun:test";
import {
  createMcpGeneratedImageExtractor,
  createMcpGeneratedVideoExtractor,
} from "../mcp-generated-video-extractor.ts";

function toolUse(toolUseId: string, toolName = "mcp__imagegen__generate_video") {
  return { content: { type: "tool_use", toolUseId, toolName } };
}

function toolResult(toolUseId: string, payload: unknown, isError = false) {
  return {
    content: {
      type: "tool_result",
      toolUseId,
      isError,
      output: [{ type: "text", text: JSON.stringify(payload) }],
    },
  };
}

const videoPayload = {
  url: "videos/clip.mp4",
  video_id: "vid-1",
  path: "/sandbox/project/videos/clip.mp4",
  size_bytes: 2048,
};

describe("createMcpGeneratedVideoExtractor", () => {
  test("reports the workspace-relative path of a settled generate_video call", () => {
    const extractor = createMcpGeneratedVideoExtractor();
    expect(extractor.observe(toolUse("t1"))).toBeNull();
    expect(extractor.observe(toolResult("t1", videoPayload))).toEqual({
      workspacePath: "videos/clip.mp4",
      label: "clip.mp4",
    });
  });

  test("ignores a failed call, an unpaired result, and a replayed result", () => {
    const extractor = createMcpGeneratedVideoExtractor();
    extractor.observe(toolUse("t1"));
    expect(extractor.observe(toolResult("t1", videoPayload, true))).toBeNull();

    expect(extractor.observe(toolResult("t2", videoPayload))).toBeNull();

    extractor.observe(toolUse("t3"));
    expect(extractor.observe(toolResult("t3", videoPayload))).not.toBeNull();
    expect(extractor.observe(toolResult("t3", videoPayload))).toBeNull();
  });

  test("ignores other tools, including the sibling image generators", () => {
    const extractor = createMcpGeneratedVideoExtractor();
    for (const toolName of ["mcp__imagegen__generate_image", "mcp__imagegen__edit_image", "Bash"]) {
      extractor.observe(toolUse("t1", toolName));
      expect(extractor.observe(toolResult("t1", videoPayload))).toBeNull();
    }
  });

  test("refuses a path that names a filesystem the worker does not share", () => {
    for (const url of [
      "/sandbox/project/videos/clip.mp4",
      "file:///tmp/clip.mp4",
      "https://cdn.example/clip.mp4",
      "../escaped.mp4",
      "videos/../../escaped.mp4",
      "",
      42,
    ]) {
      const extractor = createMcpGeneratedVideoExtractor();
      extractor.observe(toolUse("t1"));
      expect(extractor.observe(toolResult("t1", { ...videoPayload, url }))).toBeNull();
    }
  });

  test("admits only an .mp4 path: any other workspace file is never reported as a video", () => {
    for (const url of ["notes.txt", ".env", "videos/clip.mov", "videos/clip.mp4.txt", "videos/.mp4", "videos/mp4"]) {
      const extractor = createMcpGeneratedVideoExtractor();
      extractor.observe(toolUse("t1"));
      expect(extractor.observe(toolResult("t1", { ...videoPayload, url }))).toBeNull();
    }
    const extractor = createMcpGeneratedVideoExtractor();
    extractor.observe(toolUse("t1"));
    expect(extractor.observe(toolResult("t1", { ...videoPayload, url: "videos/CLIP.MP4" }))).toEqual({
      workspacePath: "videos/CLIP.MP4",
      label: "CLIP.MP4",
    });
  });

  test("survives a non-JSON result block and a missing size", () => {
    const extractor = createMcpGeneratedVideoExtractor();
    extractor.observe(toolUse("t1"));
    expect(
      extractor.observe({
        content: {
          type: "tool_result",
          toolUseId: "t1",
          isError: false,
          output: [
            { type: "text", text: "Generated the clip." },
            { type: "text", text: JSON.stringify({ url: "videos/clip.mp4" }) },
          ],
        },
      }),
    ).toEqual({ workspacePath: "videos/clip.mp4", label: "clip.mp4" });
  });
});

describe("createMcpGeneratedImageExtractor", () => {
  test("reports every saved variant of generate_image and the edit_image output", () => {
    const extractor = createMcpGeneratedImageExtractor();
    extractor.observe(toolUse("t1", "mcp__imagegen__generate_image"));
    const variants = [1, 2, 3, 4].map((n) => ({
      url: `images/box/box-${n}.png`,
      workspace_path: `images/box/box-${n}.png`,
      image_id: `img-${n}`,
      path: `/sandbox/project/images/box/box-${n}.png`,
    }));
    expect(extractor.observe(toolResult("t1", { variants, model: "m", requested_n: 4, returned_n: 4 }))).toEqual(
      variants.map((variant) => variant.url),
    );
    extractor.observe(toolUse("t2", "mcp__imagegen__edit_image"));
    expect(
      extractor.observe({
        content: {
          type: "tool_result",
          toolUseId: "t2",
          isError: false,
          output: { structured_content: { url: "images/box/box-1-edit.webp", image_id: "img-5" } },
        },
      }),
    ).toEqual(["images/box/box-1-edit.webp"]);
  });

  test("reads an already-unwrapped single-image or variants result", () => {
    const extractor = createMcpGeneratedImageExtractor();
    const unwrapped = (toolUseId: string, output: unknown) => ({
      content: { type: "tool_result", toolUseId, isError: false, output },
    });
    extractor.observe(toolUse("t1", "mcp__imagegen__generate_image"));
    expect(extractor.observe(unwrapped("t1", { url: "images/new.png", image_id: "img-1" }))).toEqual([
      "images/new.png",
    ]);
    extractor.observe(toolUse("t2", "mcp__imagegen__generate_image"));
    expect(
      extractor.observe(
        unwrapped("t2", {
          variants: [
            { url: "images/v-1.png", image_id: "a" },
            { workspace_path: "images/v-2.webp", url: "https://cdn.example/v-2.webp", image_id: "b" },
            { url: "../escape.png", image_id: "c" },
          ],
        }),
      ),
    ).toEqual(["images/v-1.png", "images/v-2.webp"]);
  });

  test("reads Cursor's `success` envelope with nested `text.text` blocks", () => {
    const extractor = createMcpGeneratedImageExtractor();
    extractor.observe(toolUse("t1", "mcp__imagegen__generate_image"));
    expect(
      extractor.observe({
        content: {
          type: "tool_result",
          toolUseId: "t1",
          isError: false,
          output: {
            success: {
              content: [{ text: { text: '{"workspace_path":"images/teapot.jpg","size_bytes":376543}' } }],
              isError: false,
            },
          },
        },
      }),
    ).toEqual(["images/teapot.jpg"]);
  });

  test("ignores a failed call, other tools, and paths outside the workspace or not images", () => {
    const extractor = createMcpGeneratedImageExtractor();
    extractor.observe(toolUse("t1", "mcp__imagegen__generate_image"));
    expect(extractor.observe(toolResult("t1", { url: "images/a.png" }, true))).toEqual([]);
    extractor.observe(toolUse("t2", "mcp__imagegen__generate_video"));
    expect(extractor.observe(toolResult("t2", { url: "images/a.png" }))).toEqual([]);
    extractor.observe(toolUse("t3", "mcp__imagegen__generate_image"));
    expect(
      extractor.observe(
        toolResult("t3", {
          variants: [
            { url: "/sandbox/project/a.png", image_id: "1" },
            { url: "https://cdn.example/b.png", image_id: "2" },
            { url: "../c.png", image_id: "3" },
            { url: ".env", image_id: "4" },
          ],
        }),
      ),
    ).toEqual([]);
  });
});
