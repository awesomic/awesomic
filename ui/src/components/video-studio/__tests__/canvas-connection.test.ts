import { describe, expect, it } from "bun:test";
import type { VideoGraphEdge, VideoNodeType } from "../../../api/video-studio";
import { canConnect, isAcyclicAfter, isHandlePairCompatible, isTerminalSource } from "../canvas-connection";

function ctxOf(nodes: Record<string, VideoNodeType>, edges: VideoGraphEdge[] = []) {
  return { nodeTypeById: new Map(Object.entries(nodes)), edges };
}

describe("isTerminalSource", () => {
  it("flags clip_sequence as terminal, everything else as a source", () => {
    expect(isTerminalSource("clip_sequence")).toBe(true);
    expect(isTerminalSource("text_input")).toBe(false);
    expect(isTerminalSource("image_input")).toBe(false);
    expect(isTerminalSource("image_generation")).toBe(false);
    expect(isTerminalSource("video_generation")).toBe(false);
  });
});

describe("isHandlePairCompatible", () => {
  it("permits text into generation nodes", () => {
    expect(isHandlePairCompatible("text_input", "image_generation")).toBe(true);
    expect(isHandlePairCompatible("text_input", "video_generation")).toBe(true);
  });

  it("permits image into both generation nodes (reference / source frame)", () => {
    expect(isHandlePairCompatible("image_input", "image_generation")).toBe(true);
    expect(isHandlePairCompatible("image_input", "video_generation")).toBe(true);
    expect(isHandlePairCompatible("image_generation", "video_generation")).toBe(true);
  });

  it("permits clip into clip_sequence", () => {
    expect(isHandlePairCompatible("video_generation", "clip_sequence")).toBe(true);
  });

  it("rejects clip into a generation node and text into clip_sequence", () => {
    expect(isHandlePairCompatible("video_generation", "image_generation")).toBe(false);
    expect(isHandlePairCompatible("text_input", "clip_sequence")).toBe(false);
  });

  it("rejects terminal-source as a source", () => {
    expect(isHandlePairCompatible("clip_sequence", "image_generation")).toBe(false);
  });
});

describe("isAcyclicAfter", () => {
  it("returns true on the first edge of an empty graph", () => {
    expect(isAcyclicAfter([], { source: "a", target: "b" }, ["a", "b"])).toBe(true);
  });

  it("rejects the candidate when it would close a cycle", () => {
    const existing = [
      { sourceNodeId: "a", targetNodeId: "b" },
      { sourceNodeId: "b", targetNodeId: "c" },
    ];
    expect(isAcyclicAfter(existing, { source: "c", target: "a" }, ["a", "b", "c"])).toBe(false);
  });

  it("rejects an immediate two-node cycle", () => {
    const existing = [{ sourceNodeId: "a", targetNodeId: "b" }];
    expect(isAcyclicAfter(existing, { source: "b", target: "a" }, ["a", "b"])).toBe(false);
  });

  it("returns false for a self-loop candidate even when no other edges exist", () => {
    expect(isAcyclicAfter([], { source: "a", target: "a" }, ["a"])).toBe(false);
  });

  it("permits a parallel branch that never re-converges into a cycle", () => {
    const existing = [
      { sourceNodeId: "a", targetNodeId: "b" },
      { sourceNodeId: "a", targetNodeId: "c" },
    ];
    expect(isAcyclicAfter(existing, { source: "b", target: "d" }, ["a", "b", "c", "d"])).toBe(true);
  });
});

describe("canConnect", () => {
  const nodes: Record<string, VideoNodeType> = {
    txt: "text_input",
    img: "image_input",
    gen: "image_generation",
    vid: "video_generation",
    seq: "clip_sequence",
  };

  it("accepts a valid text→image_generation prompt wire", () => {
    expect(canConnect({ source: "txt", target: "gen", targetHandle: "prompt" }, ctxOf(nodes))).toBe(true);
  });

  it("accepts an image→image_generation reference wire", () => {
    expect(canConnect({ source: "img", target: "gen", targetHandle: "reference" }, ctxOf(nodes))).toBe(true);
  });

  it("accepts a text-only wire into video_generation (text-to-video path, Req 2.9)", () => {
    expect(canConnect({ source: "txt", target: "vid", targetHandle: "prompt" }, ctxOf(nodes))).toBe(true);
  });

  it("accepts image output into all video checkpoint handles", () => {
    expect(canConnect({ source: "img", target: "vid", targetHandle: "first_frame" }, ctxOf(nodes))).toBe(true);
    expect(canConnect({ source: "img", target: "vid", targetHandle: "last_frame" }, ctxOf(nodes))).toBe(true);
    expect(canConnect({ source: "img", target: "vid", targetHandle: "reference" }, ctxOf(nodes))).toBe(true);
  });

  it("rejects clip output into video checkpoint handles", () => {
    expect(
      canConnect(
        { source: "vid", target: "vid2", targetHandle: "first_frame" },
        ctxOf({ ...nodes, vid2: "video_generation" }),
      ),
    ).toBe(false);
    expect(
      canConnect(
        { source: "vid", target: "vid2", targetHandle: "last_frame" },
        ctxOf({ ...nodes, vid2: "video_generation" }),
      ),
    ).toBe(false);
    expect(
      canConnect(
        { source: "vid", target: "vid2", targetHandle: "reference" },
        ctxOf({ ...nodes, vid2: "video_generation" }),
      ),
    ).toBe(false);
  });

  it("rejects text output into video image checkpoint handles", () => {
    expect(canConnect({ source: "txt", target: "vid", targetHandle: "prompt" }, ctxOf(nodes))).toBe(true);
    expect(canConnect({ source: "txt", target: "vid", targetHandle: "first_frame" }, ctxOf(nodes))).toBe(false);
    expect(canConnect({ source: "txt", target: "vid", targetHandle: "last_frame" }, ctxOf(nodes))).toBe(false);
    expect(canConnect({ source: "txt", target: "vid", targetHandle: "reference" }, ctxOf(nodes))).toBe(false);
  });

  it("rejects a self-loop", () => {
    expect(canConnect({ source: "gen", target: "gen" }, ctxOf(nodes))).toBe(false);
  });

  it("rejects an incompatible kind (clip into image_generation)", () => {
    expect(canConnect({ source: "vid", target: "gen" }, ctxOf(nodes))).toBe(false);
  });

  it("rejects an unknown endpoint", () => {
    expect(canConnect({ source: "ghost", target: "gen" }, ctxOf(nodes))).toBe(false);
    expect(canConnect({ source: null, target: "gen" }, ctxOf(nodes))).toBe(false);
  });

  it("rejects an outgoing edge from a terminal-source node", () => {
    expect(canConnect({ source: "seq", target: "vid" }, ctxOf({ ...nodes, seq2: "clip_sequence" }))).toBe(false);
  });

  it("rejects a wire that would create a cycle through existing edges", () => {
    // gen → vid → seq exists; vid → gen would form gen ⇄ vid via gen → vid (added below).
    const existing: VideoGraphEdge[] = [
      { id: "1", sourceNodeId: "gen", sourceHandle: "out", targetNodeId: "vid", targetHandle: "image" },
    ];
    // Reconnecting vid output back into gen forms a cycle gen ↔ vid.
    expect(canConnect({ source: "vid", target: "gen" }, ctxOf(nodes, existing))).toBe(false);
  });
});
