import { describe, expect, mock, test } from "bun:test";
import type { VideoSelectionContext } from "@/agent/video-selection-context.ts";
import type { PgPool } from "@/db/pool.ts";
import { resolveTurnVideoStudio } from "../agent-worker-runtime-config.ts";

const SELECTION = { selectedItemIds: ["clip-1"] } as unknown as VideoSelectionContext;

function poolReading(answer: unknown) {
  const query = mock(async () => {
    if (answer instanceof Error) throw answer;
    return { rows: [{ video_studio_enabled: answer, updated_by: null, updated_by_name: null, updated_at: null }] };
  });
  return { pool: { query } as unknown as PgPool, query };
}

describe("resolveTurnVideoStudio", () => {
  test("while the switch is on the turn keeps the canvas selection, read once from the pool's row", async () => {
    const { pool, query } = poolReading(true);
    const turn = await resolveTurnVideoStudio({ pool, queuedOrStoredVideoContext: SELECTION });
    expect(turn).toEqual({ videoStudioEnabled: true, videoContext: SELECTION });
    expect(query).toHaveBeenCalledTimes(1);
  });

  test("while the switch is off the turn carries no canvas selection", async () => {
    const { pool } = poolReading(false);
    const turn = await resolveTurnVideoStudio({ pool, queuedOrStoredVideoContext: SELECTION });
    expect(turn).toEqual({ videoStudioEnabled: false, videoContext: null });
  });

  test("an unreadable setting fails closed: off, no selection", async () => {
    const { pool } = poolReading(new Error("connection reset"));
    const turn = await resolveTurnVideoStudio({ pool, queuedOrStoredVideoContext: SELECTION });
    expect(turn).toEqual({ videoStudioEnabled: false, videoContext: null });
  });

  test("without a pool or a resolver the switch is off", async () => {
    const turn = await resolveTurnVideoStudio({ queuedOrStoredVideoContext: SELECTION });
    expect(turn).toEqual({ videoStudioEnabled: false, videoContext: null });
  });

  test("a resolver wins over the pool and is asked once", async () => {
    const { pool, query } = poolReading(false);
    const resolve = mock(async () => true);
    const turn = await resolveTurnVideoStudio({ resolve, pool, queuedOrStoredVideoContext: SELECTION });
    expect(turn).toEqual({ videoStudioEnabled: true, videoContext: SELECTION });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  test("no stored selection stays no selection even while on", async () => {
    const { pool } = poolReading(true);
    expect(await resolveTurnVideoStudio({ pool, queuedOrStoredVideoContext: null })).toEqual({
      videoStudioEnabled: true,
      videoContext: null,
    });
  });
});
