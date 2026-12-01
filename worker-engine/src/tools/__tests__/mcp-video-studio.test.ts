import { describe, expect, test } from "bun:test";
import { VIDEO_MODEL_CAPABILITY_IDS } from "../imagegen/video-model-capabilities.ts";
import { VIDEO_DURATION_BOUNDS_SECONDS } from "../imagegen/video-model-limits.ts";
import {
  buildPreviewVideoStudioCompositionResponse,
  canonicalizeVideoStudioMutationKey,
  formatSavedVideoStudioCompositionResponse,
  parseAndExecuteVideoStudioBrokerAction,
  shotSchema,
  type VideoStudioToolExecutor,
} from "../mcp-video-studio.ts";

describe("shot schema duration contract", () => {
  const [minSeconds, maxSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
  const shot = (seconds: number) => shotSchema.safeParse({ prompt: "a slow dolly shot", seconds });

  test("accepts the widest duration the catalog can actually produce", () => {
    expect(shot(maxSeconds).success).toBe(true);
    expect(shot(minSeconds).success).toBe(true);
  });

  test("rejects a duration past the catalog ceiling", () => {
    expect(shot(maxSeconds + 1).success).toBe(false);
    expect(shot(minSeconds - 1).success).toBe(false);
  });

  test("accepts Seedance 2.5 long shots through the agent-facing schema", () => {
    expect(shot(30).success).toBe(true);
    expect(maxSeconds).toBe(30);
  });

  test("the agent-facing description names no model outside the catalog", () => {
    const description = shotSchema.shape.seconds.description ?? "";
    const slugs = description.match(/[a-z0-9-]+\/[a-z0-9.-]+/g) ?? [];
    for (const slug of slugs) {
      expect(VIDEO_MODEL_CAPABILITY_IDS).toContain(slug);
    }
  });
});

describe("mcp-video-studio response helpers", () => {
  test("preview returns a graph summary with keyframe counts and compatibility notes", () => {
    const response = buildPreviewVideoStudioCompositionResponse(
      {
        model: "google/veo-3.1-lite",
        shots: [
          {
            prompt: "camera orbit around product",
            firstKeyframePrompt: "product on pedestal",
            lastKeyframePrompt: "product hero end frame",
            referencePrompt: "matte black product finish",
          },
        ],
      },
      () => "00000000-0000-4000-8000-000000000001",
    );

    expect(response.summary).toMatchObject({
      shot_count: 1,
      keyframe_count: 2,
      reference_count: 1,
    });
    expect(response.summary.model_compatibility_notes).toEqual([
      "Shot 1: google/veo-3.1-lite does not support reference image input.",
    ]);
    expect(response.next_actions.join(" ")).toContain("save_video_studio_composition");
  });

  test("save response is graph-only and does not imply generation started", () => {
    const preview = buildPreviewVideoStudioCompositionResponse({
      model: "google/veo-3.1-lite",
      shots: [{ prompt: "fast construction reveal", firstKeyframePrompt: "empty lot" }],
    });

    const saved = formatSavedVideoStudioCompositionResponse(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      preview.composition,
    );

    expect(saved.video_project_id).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(saved.summary.keyframe_count).toBe(1);
    expect(saved.note).toContain("does not start generation");
    expect(JSON.stringify(saved)).not.toMatch(/submitted|provider job|generation started/i);
  });
});

describe("Video Studio broker action dispatcher", () => {
  test("canonicalizes arbitrary stable idempotency keys while preserving valid UUIDs", () => {
    const validUuid = crypto.randomUUID();
    expect(canonicalizeVideoStudioMutationKey(validUuid)).toBe(validUuid);

    const first = canonicalizeVideoStudioMutationKey("shot-one-video-run-v1");
    expect(first).toBe(canonicalizeVideoStudioMutationKey("shot-one-video-run-v1"));
    expect(first).not.toBe(canonicalizeVideoStudioMutationKey("shot-one-video-run-v2"));
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(() => canonicalizeVideoStudioMutationKey("   ")).toThrow();
  });

  test("normalizes a stable key for the empty-project composition initializer", async () => {
    const executor: VideoStudioToolExecutor = {
      inspectProject: async (input) => input,
      previewComposition: async (input) => input,
      saveComposition: async (input) => input,
      previewEdit: async (input) => input,
      applyEdit: async (input) => input,
      runNode: async (input) => input,
      exportSequence: async (input) => input,
    };
    const key = "initialize-two-shot-project-v1";
    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "save_video_studio_composition", {
        video_project_id: crypto.randomUUID(),
        base_revision: 0,
        client_mutation_id: key,
        confirm_replace_graph: true,
        shots: [{ prompt: "Open on the product" }],
      }),
    ).resolves.toMatchObject({ clientMutationId: canonicalizeVideoStudioMutationKey(key) });
  });

  test("revalidates raw input and normalizes semantic apply before execution", async () => {
    const calls: unknown[] = [];
    const executor: VideoStudioToolExecutor = {
      inspectProject: async (input) => input,
      previewComposition: async (input) => input,
      saveComposition: async (input) => input,
      previewEdit: async (input) => input,
      applyEdit: async (input) => {
        calls.push(input);
        return { ok: true };
      },
      runNode: async (input) => input,
      exportSequence: async (input) => input,
    };
    const projectId = crypto.randomUUID();
    const mutationKey = "edit-shot-copy-v1";
    const mutationId = canonicalizeVideoStudioMutationKey(mutationKey);
    const nodeId = crypto.randomUUID();
    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "apply_video_studio_edit", {
        video_project_id: projectId,
        base_revision: 3,
        client_mutation_id: mutationKey,
        confirm_apply: true,
        operations: [{ op: "delete_node", node_id: nodeId }],
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toEqual([
      {
        videoProjectId: projectId,
        baseRevision: 3,
        clientMutationId: mutationId,
        operations: [{ op: "delete_node", nodeId }],
      },
    ]);
  });

  test("requires explicit confirmation and normalizes run/export action inputs", async () => {
    const calls: unknown[] = [];
    const executor: VideoStudioToolExecutor = {
      inspectProject: async (input) => input,
      previewComposition: async (input) => input,
      saveComposition: async (input) => input,
      previewEdit: async (input) => input,
      applyEdit: async (input) => input,
      runNode: async (input) => {
        calls.push(input);
        return { ok: true };
      },
      exportSequence: async (input) => {
        calls.push(input);
        return { ok: true };
      },
    };
    const videoProjectId = crypto.randomUUID();
    const nodeId = crypto.randomUUID();
    const runMutationKey = "run-image-node-at-revision-4";
    const exportMutationKey = "export-sequence-at-revision-4";
    const runMutationId = canonicalizeVideoStudioMutationKey(runMutationKey);
    const exportMutationId = canonicalizeVideoStudioMutationKey(exportMutationKey);

    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "run_video_studio_node", {
        video_project_id: videoProjectId,
        node_id: nodeId,
        base_revision: 4,
        client_mutation_id: runMutationKey,
        confirm_generation: true,
      }),
    ).resolves.toEqual({ ok: true });
    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "export_video_studio_sequence", {
        video_project_id: videoProjectId,
        base_revision: 4,
        client_mutation_id: exportMutationKey,
        confirm_export: true,
      }),
    ).resolves.toEqual({ ok: true });
    expect(calls).toEqual([
      {
        videoProjectId,
        nodeId,
        baseRevision: 4,
        clientMutationId: runMutationId,
      },
      {
        videoProjectId,
        baseRevision: 4,
        clientMutationId: exportMutationId,
      },
    ]);

    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "run_video_studio_node", {
        video_project_id: videoProjectId,
        node_id: nodeId,
        base_revision: 4,
        client_mutation_id: crypto.randomUUID(),
        confirm_generation: false,
      }),
    ).rejects.toThrow();
    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "export_video_studio_sequence", {
        video_project_id: videoProjectId,
        base_revision: 4,
        client_mutation_id: crypto.randomUUID(),
      }),
    ).rejects.toThrow();
  });

  test("rejects unknown actions and extra broker input fields", async () => {
    const executor = {} as VideoStudioToolExecutor;
    await expect(parseAndExecuteVideoStudioBrokerAction(executor, "unknown_video_action", {})).rejects.toThrow(
      "unknown Video Studio broker action",
    );
    await expect(
      parseAndExecuteVideoStudioBrokerAction(executor, "inspect_video_studio_project", {
        video_project_id: crypto.randomUUID(),
        bypass_scope: true,
      }),
    ).rejects.toThrow();
  });
});
