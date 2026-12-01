import { describe, expect, mock, test } from "bun:test";

const calls: string[] = [];
let fail = false;
const resolvers: Array<() => void> = [];

mock.module("@/api/gallery", () => ({
  fetchPublished: async ({ model }: { model: string }) => {
    calls.push(model);
    if (fail) throw new Error("offline");
    return { items: [{ id: `${model}-1` }, { id: `${model}-2` }, { id: `${model}-3` }, { id: `${model}-4` }] };
  },
}));

const { loadModelWorks, runLimited, MODEL_WORKS_TTL_MS } = await import("../use-model-works");

describe("runLimited", () => {
  test("runs at most three tasks at once and starts the next as one settles", async () => {
    let running = 0;
    let peak = 0;
    const task = () =>
      new Promise<void>((resolve) => {
        running += 1;
        peak = Math.max(peak, running);
        resolvers.push(() => {
          running -= 1;
          resolve();
        });
      });
    const all = Promise.all(Array.from({ length: 5 }, () => runLimited(task)));
    expect(running).toBe(3);
    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await all;
    expect(peak).toBe(3);
    expect(running).toBe(0);
  });

  test("a rejected task frees its slot", async () => {
    await expect(runLimited(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await runLimited(async () => "ok")).toBe("ok");
  });
});

describe("loadModelWorks", () => {
  test("caches per model, caps at three works, and refetches after the TTL", async () => {
    calls.length = 0;
    const first = await loadModelWorks("ttl-model", 0);
    expect(first.map((item) => item.id)).toEqual(["ttl-model-1", "ttl-model-2", "ttl-model-3"]);
    await loadModelWorks("ttl-model", MODEL_WORKS_TTL_MS - 1);
    expect(calls).toEqual(["ttl-model"]);
    await loadModelWorks("ttl-model", MODEL_WORKS_TTL_MS);
    expect(calls).toEqual(["ttl-model", "ttl-model"]);
  });

  test("a failure reads as no works and is evicted so the next call retries", async () => {
    calls.length = 0;
    fail = true;
    expect(await loadModelWorks("flaky-model", 0)).toEqual([]);
    fail = false;
    const retried = await loadModelWorks("flaky-model", 1);
    expect(retried).toHaveLength(3);
    expect(calls).toEqual(["flaky-model", "flaky-model"]);
  });
});
