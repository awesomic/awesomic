import { describe, expect, test } from "bun:test";
import {
  assertVideoModelAllowed,
  assertVideoModelSupported,
  enqueueVideoStudioNodeGeneration,
  resolveRevisionModel,
} from "../job-actions.ts";

describe("Video Studio project model policy", () => {
  test("rejects an explicitly excluded model", () => {
    expect(() => assertVideoModelAllowed("bytedance/seedance-2.0", ["bytedance/seedance-2.0"])).toThrow(
      "excluded for this video project",
    );
  });

  test("allows a model that is not excluded", () => {
    expect(() => assertVideoModelAllowed("google/veo-3.1-lite", ["bytedance/seedance-2.0"])).not.toThrow();
  });

  test("rejects a hallucinated / non-OpenRouter model id, defers empty to run time", () => {
    expect(() => assertVideoModelSupported("bytedance/seedance-1-pro")).toThrow("is not a supported video model");
    expect(() => assertVideoModelSupported("openai/sora-2")).toThrow("is not a supported video model");
    expect(() => assertVideoModelSupported("google/veo-3.1-lite")).not.toThrow();
    expect(() => assertVideoModelSupported("")).not.toThrow();
  });

  test("drops a retired or excluded model when cloning a prior job into a revision", () => {
    // A comment-driven revision copies the model off the clip it revises, and
    // that clip may predate a catalog removal. Falling back to null (the "use
    // the project default" sentinel) keeps the revision runnable instead of
    // 400ing on a model the user cannot change from the comment UI.
    expect(resolveRevisionModel("google/veo-3.1-lite", [])).toBe("google/veo-3.1-lite");
    expect(resolveRevisionModel("openai/sora-2-pro", [])).toBeNull();
    expect(resolveRevisionModel("google/veo-3.1-lite", ["google/veo-3.1-lite"])).toBeNull();
    expect(resolveRevisionModel(null, [])).toBeNull();
  });

  test("blocks an unsupported node model before inserting a paid job", async () => {
    const queries: string[] = [];
    const db = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM video_graph_nodes")) {
          return {
            rows: [
              {
                node_type: "video_generation",
                config: { prompt: "Water ripples", seconds: 4, model: "bytedance/seedance-1-pro" },
              },
            ],
          };
        }
        if (sql.includes("FROM video_graph_edges")) return { rows: [] };
        if (sql.includes("FROM video_projects")) return { rows: [{ excluded_video_models: [] }] };
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    await expect(
      enqueueVideoStudioNodeGeneration(db as never, {
        videoProjectId: crypto.randomUUID(),
        nodeId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("bytedance/seedance-1-pro is not a supported video model");
    expect(queries.some((sql) => sql.includes("INSERT INTO video_generation_jobs"))).toBe(false);
  });

  test("rejects the resolved workspace default before inserting a paid job", async () => {
    const original = process.env.VIDEO_GEN_MODEL;
    process.env.VIDEO_GEN_MODEL = "google/veo-3.1-lite";
    const queries: string[] = [];
    const db = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("FROM video_graph_nodes")) {
          return { rows: [{ node_type: "video_generation", config: { prompt: "Water ripples", seconds: 4 } }] };
        }
        if (sql.includes("FROM video_graph_edges")) return { rows: [] };
        if (sql.includes("FROM video_projects")) {
          return { rows: [{ excluded_video_models: ["google/veo-3.1-lite"] }] };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    try {
      await expect(
        enqueueVideoStudioNodeGeneration(db as never, {
          videoProjectId: crypto.randomUUID(),
          nodeId: crypto.randomUUID(),
        }),
      ).rejects.toThrow("google/veo-3.1-lite is excluded for this video project");
      expect(queries.some((sql) => sql.includes("INSERT INTO video_generation_jobs"))).toBe(false);
    } finally {
      if (original === undefined) delete process.env.VIDEO_GEN_MODEL;
      else process.env.VIDEO_GEN_MODEL = original;
    }
  });
});
