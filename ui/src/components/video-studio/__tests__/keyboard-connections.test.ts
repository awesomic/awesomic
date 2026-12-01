import { describe, expect, it } from "bun:test";
import type { VideoGraphEdge, VideoGraphNode, VideoNodeType } from "../../../api/video-studio";
import { connectionDisplayLabel, keyboardConnectionOptions, videoNodeDisplayName } from "../keyboard-connections";

function node(id: string, nodeType: VideoNodeType, title?: string): VideoGraphNode {
  return {
    id,
    nodeType,
    position: { x: 0, y: 0 },
    config: title ? { title } : {},
    createdAt: "2026-07-21T00:00:00.000Z",
    updatedAt: "2026-07-21T00:00:00.000Z",
  };
}

function edge(sourceNodeId: string, targetNodeId: string, targetHandle: string): VideoGraphEdge {
  return {
    id: `${sourceNodeId}-${targetNodeId}-${targetHandle}`,
    sourceNodeId,
    sourceHandle: "out",
    targetNodeId,
    targetHandle,
  };
}

describe("videoNodeDisplayName", () => {
  it("uses a human title plus node type without exposing the UUID", () => {
    expect(videoNodeDisplayName(node("raw-node-uuid", "video_generation", "Hero reveal"))).toBe(
      "Hero reveal (Video generation)",
    );
  });
});

describe("connectionDisplayLabel", () => {
  it("describes both human endpoints and the semantic ports without exposing UUIDs", () => {
    const nodes = [
      node("source-uuid", "text_input", "Launch copy"),
      node("target-uuid", "video_generation", "Hero shot"),
    ];

    expect(connectionDisplayLabel(edge("source-uuid", "target-uuid", "prompt"), nodes)).toBe(
      "Launch copy (Text input), Text output → Hero shot (Video generation), Motion prompt input",
    );
  });
});

describe("keyboardConnectionOptions", () => {
  it("lists semantic outgoing ports and compatible peer nodes for the selected source", () => {
    const nodes = [
      node("source-uuid", "text_input", "Launch direction"),
      node("image-uuid", "image_generation", "Hero still"),
      node("video-uuid", "video_generation", "Opening shot"),
      node("sequence-uuid", "clip_sequence", "Final cut"),
    ];

    const options = keyboardConnectionOptions("source-uuid", nodes, []);

    expect(options.map((option) => option.label)).toEqual([
      "Launch direction (Text input), Text output → Hero still (Image generation), Prompt input",
      "Launch direction (Text input), Text output → Opening shot (Video generation), Motion prompt input",
    ]);
    expect(options.every((option) => !option.label.includes("uuid"))).toBe(true);
    expect(options.map((option) => option.targetHandle)).toEqual(["prompt", "prompt"]);
  });

  it("lists each compatible incoming port when the selected node is the target", () => {
    const nodes = [node("image", "image_input", "Product packshot"), node("video", "video_generation", "Orbit shot")];

    const options = keyboardConnectionOptions("video", nodes, []);

    expect(options.map((option) => option.targetHandle)).toEqual(["first_frame", "last_frame", "reference"]);
    expect(options.map((option) => option.label)).toEqual([
      "Product packshot (Image input), Image output → Orbit shot (Video generation), First keyframe input",
      "Product packshot (Image input), Image output → Orbit shot (Video generation), Last keyframe input",
      "Product packshot (Image input), Image output → Orbit shot (Video generation), Reference image input",
    ]);
  });

  it("omits duplicate, incompatible, and cyclic candidates through the canonical validator", () => {
    const nodes = [
      node("a", "image_generation", "Still A"),
      node("b", "image_generation", "Still B"),
      node("text", "text_input", "Prompt"),
      node("sequence", "clip_sequence", "Cut"),
    ];
    const edges = [edge("a", "b", "reference"), edge("text", "a", "prompt")];

    const options = keyboardConnectionOptions("b", nodes, edges);

    expect(options.some((option) => option.sourceNodeId === "b" && option.targetNodeId === "a")).toBe(false);
    expect(options.some((option) => option.sourceNodeId === "text" && option.targetNodeId === "b")).toBe(true);
    expect(options.some((option) => option.targetNodeId === "sequence")).toBe(false);
    expect(options.some((option) => option.id === "a:out>b:reference")).toBe(false);
  });

  it("offers a terminal sequence only valid incoming clip connections", () => {
    const nodes = [
      node("video", "video_generation", "Shot one"),
      node("image", "image_generation", "Poster"),
      node("sequence", "clip_sequence", "Assembly"),
    ];

    expect(keyboardConnectionOptions("sequence", nodes, [])).toEqual([
      {
        id: "video:out>sequence:clip",
        sourceNodeId: "video",
        sourceHandle: "out",
        targetNodeId: "sequence",
        targetHandle: "clip",
        label: "Shot one (Video generation), Clip output → Assembly (Clip sequence), Clip input",
      },
    ]);
  });
});
