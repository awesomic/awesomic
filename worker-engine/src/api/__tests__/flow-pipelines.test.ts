import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createPipelinesHandlers } from "../routes/flow-pipelines.ts";

function makePool(queryResult: { rows: unknown[] }): PgPool {
  return {
    query: mock(async () => queryResult),
  } as unknown as PgPool;
}

async function parseResponse<T = unknown>(res: Response): Promise<T> {
  return res.json() as Promise<T>;
}

describe("v2 flow-pipelines read-only surface", () => {
  test("returns the v2 agentic-loop fallback when DB is empty", async () => {
    const pool = makePool({ rows: [] });
    const { handleListPipelines } = createPipelinesHandlers(pool);

    const res = await handleListPipelines(new Request("http://localhost/flows/pipelines"));

    expect(res.status).toBe(200);
    const body = await parseResponse<{ pipelines: Array<{ slug: string; phases: unknown[] }> }>(res);
    expect(body.pipelines.map((pipeline) => pipeline.slug)).toEqual(["agentic_loop"]);
    expect(body.pipelines[0]?.phases).toEqual([{ phase: "agent_turn", role: "selected_provider", dependsOn: [] }]);
  });

  test("returns DB rows when present for admin compatibility", async () => {
    const pool = makePool({
      rows: [
        {
          slug: "archived_pipeline",
          name: "Archived Pipeline",
          phases: JSON.stringify([{ phase: "legacy", role: "researcher", dependsOn: [] }]),
          is_active: false,
        },
      ],
    });
    const { handleListPipelines } = createPipelinesHandlers(pool);

    const res = await handleListPipelines(new Request("http://localhost/flows/pipelines"));

    expect(res.status).toBe(200);
    const body = await parseResponse<{ pipelines: Array<{ slug: string; phases: unknown[] }> }>(res);
    expect(body.pipelines[0]?.slug).toBe("archived_pipeline");
    expect(body.pipelines[0]?.phases).toEqual([{ phase: "legacy", role: "researcher", dependsOn: [] }]);
  });

  test("gets the v2 fallback pipeline by slug", async () => {
    const pool = makePool({ rows: [] });
    const { handleGetPipeline } = createPipelinesHandlers(pool);

    const res = await handleGetPipeline(new Request("http://localhost/flows/pipelines/agentic_loop"), "agentic_loop");

    expect(res.status).toBe(200);
    const body = await parseResponse<{ slug: string }>(res);
    expect(body.slug).toBe("agentic_loop");
  });

  test("throws 404 for unknown fallback slug", async () => {
    const pool = makePool({ rows: [] });
    const { handleGetPipeline } = createPipelinesHandlers(pool);

    await expect(
      handleGetPipeline(new Request("http://localhost/flows/pipelines/does_not_exist"), "does_not_exist"),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
  });

  test("rejects pipeline updates because v2 has no editable DAG runtime config", async () => {
    const pool = makePool({ rows: [] });
    const { handleUpdatePipeline } = createPipelinesHandlers(pool);

    const res = await handleUpdatePipeline(
      new Request("http://localhost/flows/pipelines/agentic_loop", { method: "PUT" }),
      "agentic_loop",
    );

    expect(res.status).toBe(405);
    const body = await parseResponse<{ error: string }>(res);
    expect(body.error).toBe("FLOWS_READ_ONLY");
  });
});
