import { describe, expect, test } from "bun:test";
import { buildAgentVideoStudioComposition } from "../agent-composition.ts";

function ids(...values: string[]): () => string {
  let index = 0;
  return () => values[index++] ?? `id-${index}`;
}

describe("agent Video Studio composition builder", () => {
  test("builds text, video, and clip sequence nodes with connected prompt and clip edges", () => {
    const composition = buildAgentVideoStudioComposition(
      {
        model: "bytedance/seedance-2.0-fast",
        shots: [
          { title: "Hook", prompt: "empty lot turns into foundation", seconds: 4 },
          { title: "Reveal", prompt: "finished modern home reveal", seconds: 5 },
        ],
      },
      ids("sequence", "text-1", "video-1", "text-2", "video-2"),
    );

    expect(composition.nodes.map((node) => node.node_type)).toEqual([
      "text_input",
      "video_generation",
      "text_input",
      "video_generation",
      "clip_sequence",
    ]);
    expect(composition.generationNodeIds).toEqual(["video-1", "video-2"]);
    expect(composition.clipSequenceNodeId).toBe("sequence");
    expect(composition.edges).toEqual([
      { source_node_id: "text-1", source_handle: "out", target_node_id: "video-1", target_handle: "prompt" },
      { source_node_id: "video-1", source_handle: "out", target_node_id: "sequence", target_handle: "clip" },
      { source_node_id: "text-2", source_handle: "out", target_node_id: "video-2", target_handle: "prompt" },
      { source_node_id: "video-2", source_handle: "out", target_node_id: "sequence", target_handle: "clip" },
    ]);
  });

  test("keeps per-shot model overrides and rejects empty prompts", () => {
    const composition = buildAgentVideoStudioComposition(
      {
        model: "google/veo-3.1-lite",
        shots: [{ prompt: "construction sequence", model: "google/veo-3.1-fast" }],
      },
      ids("sequence", "text-1", "video-1"),
    );

    expect(composition.nodes.find((node) => node.id === "video-1")?.config).toMatchObject({
      prompt: "construction sequence",
      model: "google/veo-3.1-fast",
    });
    expect(() => buildAgentVideoStudioComposition({ shots: [{ prompt: "  " }] }, ids("sequence"))).toThrow(
      "shots[0].prompt is required",
    );
  });

  test("builds keyframe-aware image nodes and wires them to video checkpoint handles", () => {
    const composition = buildAgentVideoStudioComposition(
      {
        model: "bytedance/seedance-2.0-fast",
        shots: [
          {
            title: "Reveal",
            prompt: "camera pushes from sketch to finished room",
            firstKeyframePrompt: "architectural sketch on drafting paper",
            lastKeyframePrompt: "finished warm modern living room",
            referencePrompt: "consistent walnut and cream interior palette",
            seconds: 6,
          },
        ],
      },
      ids("sequence", "text-1", "first-1", "last-1", "ref-1", "video-1"),
    );

    expect(composition.nodes.map((node) => [node.id, node.node_type])).toEqual([
      ["text-1", "text_input"],
      ["first-1", "image_generation"],
      ["last-1", "image_generation"],
      ["ref-1", "image_generation"],
      ["video-1", "video_generation"],
      ["sequence", "clip_sequence"],
    ]);
    expect(composition.edges).toEqual([
      { source_node_id: "text-1", source_handle: "out", target_node_id: "video-1", target_handle: "prompt" },
      { source_node_id: "first-1", source_handle: "out", target_node_id: "video-1", target_handle: "first_frame" },
      { source_node_id: "last-1", source_handle: "out", target_node_id: "video-1", target_handle: "last_frame" },
      { source_node_id: "ref-1", source_handle: "out", target_node_id: "video-1", target_handle: "reference" },
      { source_node_id: "video-1", source_handle: "out", target_node_id: "sequence", target_handle: "clip" },
    ]);
    expect(composition.summary).toMatchObject({
      shotCount: 1,
      nodeCount: 6,
      edgeCount: 5,
      keyframeCount: 2,
      referenceCount: 1,
    });
    expect(composition.summary.compatibilityNotes).toEqual([
      "Shot 1: bytedance/seedance-2.0-fast supports first-frame, last-frame, and reference image inputs.",
    ]);
  });

  test("supports loaded image assets as checkpoint sources without generation spend", () => {
    const composition = buildAgentVideoStudioComposition(
      {
        model: "google/veo-3.1-lite",
        shots: [
          {
            prompt: "match cut from first frame to final frame",
            firstImageAssetId: "11111111-1111-4111-8111-111111111111",
            lastImageAssetId: "22222222-2222-4222-8222-222222222222",
            referenceImageAssetIds: ["33333333-3333-4333-8333-333333333333"],
          },
        ],
      },
      ids("sequence", "text-1", "first-asset", "last-asset", "ref-asset", "video-1"),
    );

    expect(composition.nodes.map((node) => [node.id, node.node_type, node.config])).toContainEqual([
      "first-asset",
      "image_input",
      expect.objectContaining({ assetId: "11111111-1111-4111-8111-111111111111" }),
    ]);
    expect(composition.edges).toContainEqual({
      source_node_id: "first-asset",
      source_handle: "out",
      target_node_id: "video-1",
      target_handle: "first_frame",
    });
    expect(composition.summary.compatibilityNotes).toEqual([
      "Shot 1: google/veo-3.1-lite does not support reference image input.",
    ]);
  });

  // Layout must never place two node cards on top of each other — a clip_sequence
  // over a shot's Run controls made canvas clicks silently miss it (proven live,
  // 3-shot layout). Conservative per-type render heights (px), sourced from the
  // live node cards; width is the fixed w-72 = 288 on NodeCard.
  const CARD_WIDTH = 288;
  const heightFor = (type: string): number =>
    ({ text_input: 160, image_input: 280, image_generation: 320, video_generation: 480, clip_sequence: 300 })[type] ??
    480;

  interface Rect {
    id: string;
    type: string;
    x: number;
    y: number;
    w: number;
    h: number;
  }

  function rectsOverlap(a: Rect, b: Rect): boolean {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  }

  function toRect(n: ReturnType<typeof buildAgentVideoStudioComposition>["nodes"][number]): Rect {
    return {
      id: n.id,
      type: n.node_type,
      x: (n.position as { x: number }).x,
      y: (n.position as { y: number }).y,
      w: CARD_WIDTH,
      h: heightFor(n.node_type),
    };
  }

  function firstOverlap(composition: ReturnType<typeof buildAgentVideoStudioComposition>): string | null {
    const rects = composition.nodes.map(toRect);
    for (let i = 0; i < rects.length; i++) {
      const a = rects[i];
      for (let j = i + 1; j < rects.length; j++) {
        const b = rects[j];
        if (a && b && rectsOverlap(a, b)) return `${a.type}(${a.id}) overlaps ${b.type}(${b.id})`;
      }
    }
    return null;
  }

  test("no two node cards overlap for 1–12 shots, across keyframe/reference configs", () => {
    const shotConfigs = [
      (i: number) => ({ prompt: `shot ${i}` }),
      (i: number) => ({ prompt: `shot ${i}`, firstKeyframePrompt: "a", lastKeyframePrompt: "b" }),
      (i: number) => ({
        prompt: `shot ${i}`,
        firstKeyframePrompt: "a",
        lastKeyframePrompt: "b",
        referencePrompt: "c",
        referenceImageAssetIds: ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"],
      }),
    ];

    for (const makeShot of shotConfigs) {
      for (let shotCount = 1; shotCount <= 12; shotCount++) {
        const shots = Array.from({ length: shotCount }, (_, i) => makeShot(i + 1));
        const composition = buildAgentVideoStudioComposition({ shots, model: "bytedance/seedance-2.0-fast" });
        const overlap = firstOverlap(composition);
        expect(overlap, `shotCount=${shotCount}: ${overlap}`).toBeNull();
      }
    }
  });

  test("clip_sequence never overlaps a shot's video node (the proven-live 3-shot bug)", () => {
    const composition = buildAgentVideoStudioComposition(
      { shots: [{ prompt: "a" }, { prompt: "b" }, { prompt: "c" }] },
      ids("sequence", "text-1", "video-1", "text-2", "video-2", "text-3", "video-3"),
    );
    const seq = composition.nodes.find((n) => n.id === "sequence");
    if (!seq) throw new Error("missing sequence node");
    const seqRect = toRect(seq);
    for (const v of composition.nodes.filter((n) => n.node_type === "video_generation")) {
      expect(rectsOverlap(seqRect, toRect(v)), `sequence overlaps ${v.id}`).toBe(false);
    }
  });
});
