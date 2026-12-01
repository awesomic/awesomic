import { describe, expect, test } from "bun:test";
import {
  applyVideoStudioOperationsToGraph,
  parseVideoStudioEditRequest,
  type VideoStudioGraphSnapshot,
} from "../agent-mutations.ts";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const TEXT_ID = "20000000-0000-4000-8000-000000000001";
const SHOT_ID = "30000000-0000-4000-8000-000000000001";
const IMAGE_ID = "40000000-0000-4000-8000-000000000001";
const IMAGE_B_ID = "40000000-0000-4000-8000-000000000002";
const SEQUENCE_ID = "50000000-0000-4000-8000-000000000001";
const TAKE_A = "60000000-0000-4000-8000-000000000001";
const TAKE_B = "60000000-0000-4000-8000-000000000002";

function graph(): VideoStudioGraphSnapshot {
  return {
    nodes: [
      { id: TEXT_ID, nodeType: "text_input", position: { x: 0, y: 0 }, config: { prompt: "old" } },
      { id: SHOT_ID, nodeType: "video_generation", position: { x: 0, y: 400 }, config: { seconds: 5 } },
      {
        id: SEQUENCE_ID,
        nodeType: "clip_sequence",
        position: { x: 500, y: 400 },
        config: { clipAssetIds: [TAKE_A], clipsCurated: true },
      },
    ],
    edges: [
      { sourceNodeId: TEXT_ID, sourceHandle: "out", targetNodeId: SHOT_ID, targetHandle: "prompt" },
      { sourceNodeId: SHOT_ID, sourceHandle: "out", targetNodeId: SEQUENCE_ID, targetHandle: "clip" },
    ],
    assets: [
      { id: TAKE_A, nodeId: SHOT_ID, kind: "generated_clip" },
      { id: TAKE_B, nodeId: SHOT_ID, kind: "generated_clip" },
    ],
  };
}

describe("parseVideoStudioEditRequest", () => {
  test("parses the complete semantic operation contract", () => {
    const request = parseVideoStudioEditRequest({
      video_project_id: PROJECT_ID,
      base_revision: 2,
      client_mutation_id: "70000000-0000-4000-8000-000000000001",
      operations: [
        {
          op: "add_node",
          node: {
            id: IMAGE_ID,
            node_type: "image_input",
            position: { x: 10, y: 10 },
            config: { assetId: TAKE_A },
          },
        },
        { op: "update_node", node_id: TEXT_ID, patch: { config: { prompt: "new" } } },
        { op: "connect_reference", source_node_id: IMAGE_ID, target_shot_id: SHOT_ID },
        {
          op: "disconnect_nodes",
          source_node_id: IMAGE_ID,
          source_handle: "out",
          target_node_id: SHOT_ID,
          target_handle: "reference",
        },
        { op: "select_take", sequence_node_id: SEQUENCE_ID, shot_id: SHOT_ID, asset_id: TAKE_B },
        { op: "reorder_sequence", sequence_node_id: SEQUENCE_ID, asset_ids: [TAKE_B] },
        { op: "delete_node", node_id: IMAGE_ID },
      ],
      focus_shot_id: SHOT_ID,
    });

    expect(request.videoProjectId).toBe(PROJECT_ID);
    expect(request.baseRevision).toBe(2);
    expect(request.operations.map((operation) => operation.op)).toEqual([
      "add_node",
      "update_node",
      "connect_reference",
      "disconnect_nodes",
      "select_take",
      "reorder_sequence",
      "delete_node",
    ]);
  });

  test("rejects unknown operation fields instead of silently ignoring them", () => {
    expect(() =>
      parseVideoStudioEditRequest({
        video_project_id: PROJECT_ID,
        base_revision: 0,
        client_mutation_id: crypto.randomUUID(),
        operations: [{ op: "delete_node", node_id: TEXT_ID, force: true }],
      }),
    ).toThrow();
  });
});

describe("applyVideoStudioOperationsToGraph", () => {
  test("normalizes agent-authored node config aliases to the canonical Studio prompt key", () => {
    const imageId = crypto.randomUUID();
    const result = applyVideoStudioOperationsToGraph({ nodes: [], edges: [], assets: [] }, [
      {
        op: "add_node",
        node: { id: TEXT_ID, nodeType: "text_input", position: { x: 0, y: 0 }, config: { text: "Title card" } },
      },
      {
        op: "add_node",
        node: {
          id: imageId,
          nodeType: "image_generation",
          position: { x: 0, y: 200 },
          config: { text: "Neon title card" },
        },
      },
      {
        op: "add_node",
        node: {
          id: SHOT_ID,
          nodeType: "video_generation",
          position: { x: 0, y: 500 },
          config: { direction: "Push in slowly" },
        },
      },
      {
        op: "add_node",
        node: { id: SEQUENCE_ID, nodeType: "clip_sequence", position: { x: 500, y: 500 }, config: {} },
      },
    ]);

    expect(result.nodes.find((node) => node.id === TEXT_ID)?.config).toEqual({ prompt: "Title card" });
    expect(result.nodes.find((node) => node.id === imageId)?.config).toEqual({ prompt: "Neon title card" });
    expect(result.nodes.find((node) => node.id === SHOT_ID)?.config).toEqual({ prompt: "Push in slowly" });
  });

  test("supports the complete native Studio node and port workflow", () => {
    const imageInputId = crypto.randomUUID();
    const imageGenerationId = crypto.randomUUID();
    const result = applyVideoStudioOperationsToGraph({ nodes: [], edges: [], assets: [] }, [
      {
        op: "add_node",
        node: { id: TEXT_ID, nodeType: "text_input", position: { x: 0, y: 0 }, config: { prompt: "shot" } },
      },
      {
        op: "add_node",
        node: { id: imageInputId, nodeType: "image_input", position: { x: 0, y: 200 }, config: {} },
      },
      {
        op: "add_node",
        node: {
          id: imageGenerationId,
          nodeType: "image_generation",
          position: { x: 300, y: 200 },
          config: {},
        },
      },
      {
        op: "add_node",
        node: { id: SHOT_ID, nodeType: "video_generation", position: { x: 0, y: 500 }, config: {} },
      },
      {
        op: "add_node",
        node: { id: SEQUENCE_ID, nodeType: "clip_sequence", position: { x: 500, y: 500 }, config: {} },
      },
      {
        op: "connect_nodes",
        sourceNodeId: TEXT_ID,
        sourceHandle: "out",
        targetNodeId: imageGenerationId,
        targetHandle: "prompt",
      },
      {
        op: "connect_nodes",
        sourceNodeId: imageInputId,
        sourceHandle: "out",
        targetNodeId: imageGenerationId,
        targetHandle: "reference",
      },
      {
        op: "connect_nodes",
        sourceNodeId: TEXT_ID,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "prompt",
      },
      {
        op: "connect_nodes",
        sourceNodeId: imageGenerationId,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "first_frame",
      },
      { op: "connect_reference", sourceNodeId: imageInputId, targetShotId: SHOT_ID },
      {
        op: "connect_nodes",
        sourceNodeId: SHOT_ID,
        sourceHandle: "out",
        targetNodeId: SEQUENCE_ID,
        targetHandle: "clip",
      },
    ]);

    expect(result.nodes.map((node) => node.nodeType)).toEqual([
      "text_input",
      "image_input",
      "image_generation",
      "video_generation",
      "clip_sequence",
    ]);
    expect(result.edges).toHaveLength(6);
  });

  test("updates stable nodes, adds a node, and connects an image reference", () => {
    const result = applyVideoStudioOperationsToGraph(graph(), [
      {
        op: "update_node",
        nodeId: TEXT_ID,
        patch: { config: { prompt: "new prompt" }, position: { x: 20, y: 30 } },
      },
      {
        op: "add_node",
        node: { id: IMAGE_ID, nodeType: "image_input", position: { x: 20, y: 200 }, config: {} },
      },
      { op: "connect_reference", sourceNodeId: IMAGE_ID, targetShotId: SHOT_ID },
    ]);

    expect(result.nodes.find((node) => node.id === TEXT_ID)).toMatchObject({
      id: TEXT_ID,
      position: { x: 20, y: 30 },
      config: { prompt: "new prompt" },
    });
    expect(result.nodes.find((node) => node.id === SHOT_ID)?.id).toBe(SHOT_ID);
    expect(result.edges).toContainEqual({
      sourceNodeId: IMAGE_ID,
      sourceHandle: "out",
      targetNodeId: SHOT_ID,
      targetHandle: "reference",
    });
  });

  test("select_take replaces same-shot entries and reorder_sequence is explicit", () => {
    const selected = applyVideoStudioOperationsToGraph(graph(), [
      { op: "select_take", sequenceNodeId: SEQUENCE_ID, shotId: SHOT_ID, assetId: TAKE_B },
      { op: "reorder_sequence", sequenceNodeId: SEQUENCE_ID, assetIds: [TAKE_B] },
    ]);
    expect(selected.nodes.find((node) => node.id === SEQUENCE_ID)?.config).toMatchObject({
      clipAssetIds: [TAKE_B],
      clipsCurated: true,
    });
  });

  test("delete_node removes incident edges without deleting unrelated nodes", () => {
    const result = applyVideoStudioOperationsToGraph(graph(), [{ op: "delete_node", nodeId: TEXT_ID }]);
    expect(result.nodes.map((node) => node.id)).toEqual([SHOT_ID, SEQUENCE_ID]);
    expect(result.edges).toEqual([
      { sourceNodeId: SHOT_ID, sourceHandle: "out", targetNodeId: SEQUENCE_ID, targetHandle: "clip" },
    ]);
  });

  test("deleting a video shot also removes every take from that shot from sequences", () => {
    const result = applyVideoStudioOperationsToGraph(graph(), [{ op: "delete_node", nodeId: SHOT_ID }]);
    expect(result.nodes.find((node) => node.id === SEQUENCE_ID)?.config).toMatchObject({
      clipAssetIds: [],
      clipsCurated: true,
    });
  });

  test("reorder_sequence rejects two takes produced by the same shot", () => {
    expect(() =>
      applyVideoStudioOperationsToGraph(graph(), [
        { op: "reorder_sequence", sequenceNodeId: SEQUENCE_ID, assetIds: [TAKE_A, TAKE_B] },
      ]),
    ).toThrow("one take per video shot");
  });

  test("rejects cross-project/shot takes and graph cycles", () => {
    expect(() =>
      applyVideoStudioOperationsToGraph(graph(), [
        { op: "select_take", sequenceNodeId: SEQUENCE_ID, shotId: SHOT_ID, assetId: crypto.randomUUID() },
      ]),
    ).toThrow("generated clip");

    expect(() =>
      applyVideoStudioOperationsToGraph(graph(), [
        {
          op: "connect_nodes",
          sourceNodeId: SHOT_ID,
          sourceHandle: "out",
          targetNodeId: TEXT_ID,
          targetHandle: "prompt",
        },
      ]),
    ).toThrow();
  });

  test("rejects unknown handles even when the node port kinds are otherwise compatible", () => {
    expect(() =>
      applyVideoStudioOperationsToGraph(graph(), [
        {
          op: "connect_nodes",
          sourceNodeId: TEXT_ID,
          sourceHandle: "out",
          targetNodeId: SHOT_ID,
          targetHandle: "made_up_prompt",
        },
      ]),
    ).toThrow("incompatible Video Studio handles");
  });

  test("requires semantic sequence operations instead of config-patch bypasses", () => {
    expect(() =>
      applyVideoStudioOperationsToGraph(graph(), [
        {
          op: "update_node",
          nodeId: SEQUENCE_ID,
          patch: { config: { clipAssetIds: [TAKE_B] } },
        },
      ]),
    ).toThrow("use reorder_sequence or select_take");
  });

  test("replaces singleton incoming connections deterministically but keeps references multi-edge", () => {
    const withImages = applyVideoStudioOperationsToGraph(graph(), [
      {
        op: "add_node",
        node: { id: IMAGE_ID, nodeType: "image_generation", position: { x: 20, y: 200 }, config: {} },
      },
      {
        op: "add_node",
        node: { id: IMAGE_B_ID, nodeType: "image_generation", position: { x: 220, y: 200 }, config: {} },
      },
      {
        op: "connect_nodes",
        sourceNodeId: IMAGE_ID,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "first_frame",
      },
      {
        op: "connect_nodes",
        sourceNodeId: IMAGE_B_ID,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "first_frame",
      },
      { op: "connect_reference", sourceNodeId: IMAGE_ID, targetShotId: SHOT_ID },
      { op: "connect_reference", sourceNodeId: IMAGE_B_ID, targetShotId: SHOT_ID },
    ]);

    expect(
      withImages.edges.filter((edge) => edge.targetNodeId === SHOT_ID && edge.targetHandle === "first_frame"),
    ).toEqual([
      {
        sourceNodeId: IMAGE_B_ID,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "first_frame",
      },
    ]);
    expect(
      withImages.edges.filter((edge) => edge.targetNodeId === SHOT_ID && edge.targetHandle === "reference"),
    ).toHaveLength(2);
  });

  test("rejects wiring a reference into a video shot through the generic connect_nodes op", () => {
    expect(() =>
      applyVideoStudioOperationsToGraph({ nodes: [], edges: [], assets: [] }, [
        { op: "add_node", node: { id: IMAGE_ID, nodeType: "image_generation", position: { x: 0, y: 0 }, config: {} } },
        {
          op: "add_node",
          node: {
            id: SHOT_ID,
            nodeType: "video_generation",
            position: { x: 0, y: 400 },
            config: { model: "google/veo-3.1-fast" },
          },
        },
        {
          op: "connect_nodes",
          sourceNodeId: IMAGE_ID,
          sourceHandle: "out",
          targetNodeId: SHOT_ID,
          targetHandle: "reference",
        },
      ]),
    ).toThrow("google/veo-3.1-fast does not support reference image input");
  });

  test("rejects a reference wired into a video shot whose explicit model lacks reference input", () => {
    expect(() =>
      applyVideoStudioOperationsToGraph({ nodes: [], edges: [], assets: [] }, [
        { op: "add_node", node: { id: IMAGE_ID, nodeType: "image_input", position: { x: 0, y: 0 }, config: {} } },
        {
          op: "add_node",
          node: {
            id: SHOT_ID,
            nodeType: "video_generation",
            position: { x: 0, y: 400 },
            config: { model: "kwaivgi/kling-v3.0-pro" },
          },
        },
        { op: "connect_reference", sourceNodeId: IMAGE_ID, targetShotId: SHOT_ID },
      ]),
    ).toThrow("kwaivgi/kling-v3.0-pro does not support reference image input");
  });

  test("allows keyframe + reference wiring the explicit model supports, and defers empty-model nodes", () => {
    const supported = applyVideoStudioOperationsToGraph({ nodes: [], edges: [], assets: [] }, [
      { op: "add_node", node: { id: IMAGE_ID, nodeType: "image_input", position: { x: 0, y: 0 }, config: {} } },
      {
        op: "add_node",
        node: {
          id: SHOT_ID,
          nodeType: "video_generation",
          position: { x: 0, y: 400 },
          config: { model: "bytedance/seedance-2.0" },
        },
      },
      {
        op: "connect_nodes",
        sourceNodeId: IMAGE_ID,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "last_frame",
      },
      { op: "connect_reference", sourceNodeId: IMAGE_ID, targetShotId: SHOT_ID },
    ]);
    expect(supported.edges).toHaveLength(2);

    // Empty model = "use the project default"; capability enforcement is deferred
    // to the run-time gate, so an incompatible-looking edge must still be allowed.
    const imageB = crypto.randomUUID();
    const defaultShot = crypto.randomUUID();
    const deferred = applyVideoStudioOperationsToGraph({ nodes: [], edges: [], assets: [] }, [
      { op: "add_node", node: { id: imageB, nodeType: "image_input", position: { x: 0, y: 0 }, config: {} } },
      {
        op: "add_node",
        node: { id: defaultShot, nodeType: "video_generation", position: { x: 0, y: 400 }, config: {} },
      },
      {
        op: "connect_nodes",
        sourceNodeId: imageB,
        sourceHandle: "out",
        targetNodeId: defaultShot,
        targetHandle: "last_frame",
      },
    ]);
    expect(deferred.edges).toHaveLength(1);
  });

  test("disconnect_nodes removes the exact edge without deleting either node", () => {
    const result = applyVideoStudioOperationsToGraph(graph(), [
      {
        op: "disconnect_nodes",
        sourceNodeId: TEXT_ID,
        sourceHandle: "out",
        targetNodeId: SHOT_ID,
        targetHandle: "prompt",
      },
    ]);

    expect(result.nodes).toHaveLength(graph().nodes.length);
    expect(result.edges).not.toContainEqual(graph().edges[0]);
  });
});
