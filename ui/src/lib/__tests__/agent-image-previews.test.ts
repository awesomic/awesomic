import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import {
  buildAssistantImagePreviewMap,
  buildImageToolResultMap,
  getGeneratedImagePreview,
  getGeneratedImagePreviewWorkspacePaths,
  getImagegenToolResultWorkspacePaths,
  resolveGeneratedImageWorkspacePath,
} from "../agent-image-previews";
import { buildAgentSessionTimeline } from "../agent-session-timeline";
import { groupAgentTranscript } from "../agent-transcript-groups";

function env(
  seq: number,
  type: AgentEventEnvelope["messageType"],
  content: AgentEventEnvelope["content"],
  parentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-a",
    seq,
    role: type === "tool_result" ? "tool" : type === "lifecycle" || type === "file_write" ? "system" : "assistant",
    messageType: type,
    content,
    parentId,
    subagentId: null,
    createdAt: `2026-05-28T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

function toolResult(payload: unknown) {
  return {
    output: [{ type: "text", text: JSON.stringify(payload) }],
    isError: false,
  };
}

describe("getGeneratedImagePreview", () => {
  it("parses imagegen variant batches from tool results", () => {
    const tool = env(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_image",
      toolUseId: "tool-image",
      input: { prompt: "  A cinematic\nlaunch poster  " },
    });
    const timeline = buildAgentSessionTimeline([tool]);

    const preview = getGeneratedImagePreview(
      tool,
      toolResult({
        variants: [
          { url: "images/a.png", image_id: "img-a" },
          { url: "images/b.png", image_id: "img-b" },
        ],
        returned_n: 2,
      }),
      timeline,
    );

    expect(preview?.kind).toBe("variants");
    if (!preview || preview.kind !== "variants") throw new Error("expected variant preview");
    expect(preview.payload.variants).toHaveLength(2);
    expect(preview.altText).toBe("A cinematic launch poster");
  });

  it("uses the edit instruction as alt text for edited images", () => {
    const tool = env(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__edit_image",
      toolUseId: "tool-edit-image",
      input: { instruction: "Replace the daytime sky with a starry night" },
    });
    const preview = getGeneratedImagePreview(
      tool,
      toolResult({ url: "images/night.png", image_id: "img-night" }),
      buildAgentSessionTimeline([tool]),
    );

    expect(preview?.kind).toBe("single");
    expect(preview?.altText).toBe("Replace the daytime sky with a starry night");
  });
});

describe("buildImageToolResultMap", () => {
  it("pairs durable tool results by parent id and tool-use id fallback", () => {
    const firstTool = env(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_image",
      toolUseId: "generate-image",
      input: {},
    });
    const secondTool = env(2, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__edit_image",
      toolUseId: "edit-image",
      input: {},
    });
    const firstResult = env(
      3,
      "tool_result",
      {
        type: "tool_result",
        toolUseId: "generate-image",
        output: { structured_content: { url: "images/a.png", image_id: "img-a" } },
        isError: false,
      },
      firstTool.id,
    );
    const secondResult = env(4, "tool_result", {
      type: "tool_result",
      toolUseId: "edit-image",
      output: { structured_content: { url: "images/b.png", image_id: "img-b" } },
      isError: false,
    });

    const results = buildImageToolResultMap([firstTool, secondTool, firstResult, secondResult]);

    expect(results.get(firstTool.id)?.output).toEqual(firstResult.content.output);
    expect(results.get(secondTool.id)?.output).toEqual(secondResult.content.output);
  });
});

describe("buildAssistantImagePreviewMap", () => {
  it("attaches completed image previews to the following assistant message", () => {
    const envelopes = [
      env(1, "message", { type: "message", role: "user", text: "generate images" }),
      env(2, "tool_use", {
        type: "tool_use",
        toolName: "mcp__imagegen__generate_image",
        toolUseId: "tool-image",
        input: {},
      }),
      env(
        3,
        "tool_result",
        {
          type: "tool_result",
          toolUseId: "tool-image",
          output: toolResult({
            variants: [
              { url: "images/a.png", image_id: "img-a" },
              { url: "images/b.png", image_id: "img-b" },
            ],
            returned_n: 2,
          }).output,
          isError: false,
        },
        "env-2",
      ),
      env(4, "message", { type: "message", role: "assistant", text: "Done." }),
    ];

    const toolResults = new Map([["env-2", toolResult({ variants: [{ url: "images/a.png", image_id: "img-a" }] })]]);
    const map = buildAssistantImagePreviewMap(
      groupAgentTranscript(envelopes),
      toolResults,
      buildAgentSessionTimeline(envelopes),
    );

    expect(map.get("env-4")).toHaveLength(1);
    expect(map.get("env-4")?.[0]?.kind).toBe("variants");
  });
});

describe("getGeneratedImagePreviewWorkspacePaths", () => {
  it("normalizes single and variant image paths for exact-path dedupe", () => {
    const paths = getGeneratedImagePreviewWorkspacePaths([
      {
        id: "single",
        kind: "single",
        payload: {
          url: "https://cdn.example.com/hero.png",
          path: "/app/worker-engine/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/images/hero.png",
          image_id: "hero",
        },
        elapsedLabel: undefined,
        durationLabel: undefined,
      },
      {
        id: "variants",
        kind: "variants",
        payload: {
          variants: [
            { url: "images/card.png", image_id: "card" },
            { url: "images/./card.png", image_id: "card-duplicate" },
          ],
        },
        elapsedLabel: undefined,
        durationLabel: undefined,
      },
    ]);

    expect([...paths]).toEqual(["images/hero.png", "images/card.png"]);
  });

  it("ignores external-only and non-image preview URLs", () => {
    const paths = getGeneratedImagePreviewWorkspacePaths([
      {
        id: "external",
        kind: "single",
        payload: { url: "https://cdn.example.com/hero.png", image_id: "external" },
        elapsedLabel: undefined,
        durationLabel: undefined,
      },
      {
        id: "not-image",
        kind: "single",
        payload: { url: "reports/result.pdf", image_id: "pdf" },
        elapsedLabel: undefined,
        durationLabel: undefined,
      },
      {
        id: "reference-image",
        kind: "single",
        payload: { url: "references/source.png", image_id: "reference" },
        elapsedLabel: undefined,
        durationLabel: undefined,
      },
    ]);

    expect(paths.size).toBe(0);
  });

  it("canonicalizes imagegen-owned paths and rejects other workspace images", () => {
    expect(resolveGeneratedImageWorkspacePath("images//./hero.png")).toBe("images/hero.png");
    expect(
      resolveGeneratedImageWorkspacePath(
        "/app/worker-engine/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/images/./hero.png",
      ),
    ).toBe("images/hero.png");
    expect(resolveGeneratedImageWorkspacePath("references/hero.png")).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("images/../references/hero.png")).toBeNull();
  });
});

describe("getImagegenToolResultWorkspacePaths", () => {
  it("harvests exact custom image paths from successful imagegen singles and variants", () => {
    const generate = env(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_image",
      toolUseId: "generate-image",
      input: {},
    });
    const edit = env(2, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__edit_image",
      toolUseId: "edit-image",
      input: {},
    });

    const paths = getImagegenToolResultWorkspacePaths(
      [generate, edit],
      new Map([
        [
          generate.id,
          toolResult({
            variants: [
              {
                path: "/app/worker-engine/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/src/assets/forged.png",
                url: "src/assets/hero.png",
                image_id: "hero",
              },
              { url: "public/assets/card.png", image_id: "card" },
              { url: "src/assets/./hero.png", image_id: "hero-repeat" },
            ],
          }),
        ],
        [edit.id, toolResult({ url: "static/img/edited.png", image_id: "edited" })],
      ]),
    );

    expect([...paths]).toEqual(["src/assets/hero.png", "public/assets/card.png", "static/img/edited.png"]);
  });

  it("excludes errored, malformed, non-imagegen, video, and denied-directory results", () => {
    const generate = env(1, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_image",
      toolUseId: "generate-image",
      input: {},
    });
    const erroredEdit = env(2, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__edit_image",
      toolUseId: "errored-edit",
      input: {},
    });
    const video = env(3, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_video",
      toolUseId: "video",
      input: {},
    });
    const unrelated = env(4, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "read", input: {} });
    const malformed = env(5, "tool_use", {
      type: "tool_use",
      toolName: "mcp__imagegen__generate_image",
      toolUseId: "malformed",
      input: {},
    });

    const paths = getImagegenToolResultWorkspacePaths(
      [generate, erroredEdit, video, unrelated, malformed],
      new Map([
        [
          generate.id,
          toolResult({
            variants: [
              { url: "references/source.png", image_id: "reference" },
              { url: "imports/source.png", image_id: "import" },
              { url: "artifacts/deploys/source.png", image_id: "provider-internal" },
              { url: "Artifacts/Deploys/case-folded.png", image_id: "provider-internal-case" },
              { url: "src/.cache/source.png", image_id: "hidden" },
              { url: "node_modules/source.png", image_id: "dependency" },
            ],
          }),
        ],
        [erroredEdit.id, { ...toolResult({ url: "src/assets/error.png", image_id: "error" }), isError: true }],
        [video.id, toolResult({ url: "src/assets/video-poster.png", image_id: "video" })],
        [unrelated.id, toolResult({ url: "src/assets/read.png", image_id: "read" })],
        [malformed.id, { output: [{ type: "text", text: "not-json" }], isError: false }],
      ]),
    );

    expect(paths.size).toBe(0);
  });
});

describe("resolveGeneratedImageWorkspacePath", () => {
  it("allows transcript-produced custom paths while retaining the images fallback", () => {
    const transcriptPaths = new Set(["src/assets/hero.png"]);

    expect(resolveGeneratedImageWorkspacePath("src/assets/./hero.png", transcriptPaths)).toBe("src/assets/hero.png");
    expect(resolveGeneratedImageWorkspacePath("images/anything.png", transcriptPaths)).toBe("images/anything.png");
    expect(resolveGeneratedImageWorkspacePath("src/assets/not-produced.png", transcriptPaths)).toBeNull();
  });

  it("normalizes workspace-absolute transcript paths and rejects unsafe candidates", () => {
    const transcriptPaths = new Set([
      "src/assets/hero.png",
      "references/source.png",
      "artifacts/deploys/source.png",
      "Artifacts/Deploys/case-folded.png",
      "src/.cache/hidden.png",
      "node_modules/dependency.png",
    ]);

    expect(resolveGeneratedImageWorkspacePath("/tmp/hero.png", transcriptPaths)).toBeNull();
    expect(
      resolveGeneratedImageWorkspacePath(
        "/app/worker-engine/artifacts/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/src/assets/hero.png",
        transcriptPaths,
      ),
    ).toBe("src/assets/hero.png");
    expect(
      resolveGeneratedImageWorkspacePath(
        "%2Fapp%2Fworker-engine%2Fartifacts%2F3d72c41b-5c04-4b74-ae01-2f541cc4e24d%2Fsrc%2Fassets%2Fhero.png",
        transcriptPaths,
      ),
    ).toBe("src/assets/hero.png");
    expect(resolveGeneratedImageWorkspacePath("https://example.com/hero.png", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("data:image/png;base64,abc", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("src/assets/hero.txt", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("references/source.png", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("artifacts/deploys/source.png", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("Artifacts/Deploys/case-folded.png", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("src/.cache/hidden.png", transcriptPaths)).toBeNull();
    expect(resolveGeneratedImageWorkspacePath("node_modules/dependency.png", transcriptPaths)).toBeNull();
  });

  it("keeps deny matching segment-aware", () => {
    const transcriptPaths = new Set(["artifacts/deploys-extra/hero.png", "artifacts/releases/deploys/hero.png"]);

    expect(resolveGeneratedImageWorkspacePath("artifacts/deploys-extra/hero.png", transcriptPaths)).toBe(
      "artifacts/deploys-extra/hero.png",
    );
    expect(resolveGeneratedImageWorkspacePath("artifacts/releases/deploys/hero.png", transcriptPaths)).toBe(
      "artifacts/releases/deploys/hero.png",
    );
  });
});
