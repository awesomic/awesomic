// worker-engine/src/rag/__tests__/search-templates-rag.test.ts
//
// Unit-tests the shared search orchestration WITHOUT a DB/embedding API by
// INJECTING fake primitives (no mock.module — that replaces modules process-wide
// and pollutes every other test). Locks the rate-limit short-circuit, the k clamp,
// and the finalize-on-every-path invariant the host broker + MCP both depend on.
import { beforeEach, describe, expect, test } from "bun:test";
import { searchTemplatesRag, TEMPLATES_RAG_MAX_K, type TemplatesRagDeps } from "../search-templates-rag.ts";

const state = {
  reserveReturn: "call-1" as string | null,
  embedThrow: null as Error | null,
  retrieveThrow: null as Error | null,
  retrieveReturn: [] as Array<Record<string, unknown>>,
  finalized: [] as Array<{ status: string }>,
  lastK: undefined as number | undefined,
};

function deps(): TemplatesRagDeps {
  return {
    pool: {} as never,
    embedConfig: { model: "m", dimensions: 3 } as never,
    reserveCall: async () => state.reserveReturn,
    embedText: async () => {
      if (state.embedThrow) throw state.embedThrow;
      return [0.1, 0.2, 0.3];
    },
    retrieveTemplates: async (_pool, _vec, opts) => {
      state.lastK = opts.k;
      if (state.retrieveThrow) throw state.retrieveThrow;
      return state.retrieveReturn as never;
    },
    finalizeCall: async (_pool, _id, status) => {
      state.finalized.push({ status });
    },
  };
}

const params = (over: Record<string, unknown> = {}) => ({
  runId: "run-1",
  phase: "ui_design",
  role: "agent",
  query: "saas pricing page",
  ...over,
});

beforeEach(() => {
  state.reserveReturn = "call-1";
  state.embedThrow = null;
  state.retrieveThrow = null;
  state.retrieveReturn = [];
  state.finalized = [];
  state.lastK = undefined;
});

describe("searchTemplatesRag", () => {
  test("answers embedding_unavailable without touching the DB when the server has no embed key", async () => {
    let reserved = false;
    const out = await searchTemplatesRag(
      {
        ...deps(),
        embedConfig: null,
        reserveCall: async () => {
          reserved = true;
          return "call-1";
        },
      },
      params(),
    );
    expect(out.isError).toBe(true);
    expect(out.payload.error).toBe("embedding_unavailable");
    expect(reserved).toBe(false);
    expect(state.finalized).toEqual([]);
  });

  test("short-circuits with isError when the call is rate-limited (reserve → null)", async () => {
    state.reserveReturn = null;
    const out = await searchTemplatesRag(deps(), params());
    expect(out.isError).toBe(true);
    expect(out.payload.error).toBe("rate_limited");
    expect(state.finalized.length).toBe(0); // nothing reserved → nothing to finalize
  });

  test("clamps k to the max and finalizes ok on a successful search", async () => {
    state.retrieveReturn = [
      { source: "s", sourceId: "tpl-1", title: "T", kind: "pricing", tags: ["a"], similarity: 0.9, descriptor: "d" },
    ];
    const out = await searchTemplatesRag(deps(), params({ k: 999 }));
    expect(out.isError).toBe(false);
    expect(state.lastK).toBe(TEMPLATES_RAG_MAX_K);
    expect((out.payload.results as unknown[]).length).toBe(1);
    expect(state.finalized).toEqual([{ status: "ok" }]);
  });

  test("clamps a k below one up to one, as the broker does, now that the schema admits it", async () => {
    await searchTemplatesRag(deps(), params({ k: 0 }));
    expect(state.lastK).toBe(1);
  });

  test("finalizes 'empty' when there are no matches", async () => {
    const out = await searchTemplatesRag(deps(), params());
    expect(out.isError).toBe(false);
    expect(state.finalized).toEqual([{ status: "empty" }]);
  });

  test("finalizes and returns isError when embedding fails (no unfinalized reserved row)", async () => {
    state.embedThrow = Object.assign(new Error("down"), { name: "Error" });
    const out = await searchTemplatesRag(deps(), params());
    expect(out.isError).toBe(true);
    expect(out.payload.error).toBe("embedding_unavailable");
    expect(state.finalized).toEqual([{ status: "embedding_unavailable" }]);
  });

  test("finalizes when retrieval throws (the rate-limit-leak invariant)", async () => {
    state.retrieveThrow = new Error("pgvector down");
    const out = await searchTemplatesRag(deps(), params());
    expect(out.isError).toBe(true);
    expect(state.finalized).toEqual([{ status: "embedding_unavailable" }]);
  });

  test("finalizes 'timeout' when the embedding call times out", async () => {
    state.embedThrow = Object.assign(new Error("slow"), { name: "TimeoutError" });
    const out = await searchTemplatesRag(deps(), params());
    expect(out.isError).toBe(true);
    expect(state.finalized).toEqual([{ status: "timeout" }]);
  });
});
