import { describe, expect, test } from "bun:test";
import { createServer } from "../server.ts";
import { bypassesGlobalUploadMutationRateLimit } from "../upload-mutation-rate-limit.ts";

const FILE_ID = "11111111-1111-4111-8111-111111111111";

function exhaustedGlobalRateLimitRedis() {
  return {
    incr: async () => 61,
    expire: async () => 1,
    ttl: async () => 60,
  };
}

describe("project-file upload global mutation limiter", () => {
  test("bypasses only exact init, completion, and cancellation routes", () => {
    expect(bypassesGlobalUploadMutationRateLimit("POST", "/files/upload-init")).toBe(true);
    expect(bypassesGlobalUploadMutationRateLimit("POST", `/files/${FILE_ID}/upload-chunks/complete`)).toBe(true);
    expect(
      bypassesGlobalUploadMutationRateLimit("POST", "/uploads/imports/22222222-2222-4222-8222-222222222222/complete"),
    ).toBe(true);

    expect(bypassesGlobalUploadMutationRateLimit("POST", "/files/upload-complete")).toBe(false);
    expect(bypassesGlobalUploadMutationRateLimit("POST", "/files/not-a-uuid/upload-chunks/complete")).toBe(false);
    expect(bypassesGlobalUploadMutationRateLimit("POST", `/files/${FILE_ID}/upload-chunks/complete/`)).toBe(false);
    expect(bypassesGlobalUploadMutationRateLimit("DELETE", `/files/${FILE_ID}/upload-chunks`)).toBe(true);
    expect(bypassesGlobalUploadMutationRateLimit("DELETE", `/files/${FILE_ID}`)).toBe(false);
    expect(bypassesGlobalUploadMutationRateLimit("DELETE", `/files/${FILE_ID}/upload-chunks/`)).toBe(false);
    expect(bypassesGlobalUploadMutationRateLimit("PATCH", "/files/upload-init")).toBe(false);
    expect(bypassesGlobalUploadMutationRateLimit("POST", "/projects")).toBe(false);
  });

  test("keeps init, completion, and cancellation available without exempting unrelated mutations", async () => {
    const server = createServer({
      pool: { query: async () => ({ rows: [], rowCount: 0 }) },
      redis: exhaustedGlobalRateLimitRedis(),
      eventBus: {},
      eventStore: {},
      port: 0,
    } as never);

    try {
      const init = await server.server.fetch(new Request("http://test/files/upload-init", { method: "POST" }));
      const complete = await server.server.fetch(
        new Request(`http://test/files/${FILE_ID}/upload-chunks/complete`, { method: "POST" }),
      );
      const chunkPut = await server.server.fetch(
        new Request(`http://test/files/${FILE_ID}/upload-chunks/0`, { method: "PUT" }),
      );
      const cancel = await server.server.fetch(
        new Request(`http://test/files/${FILE_ID}/upload-chunks`, { method: "DELETE" }),
      );
      const retiredComplete = await server.server.fetch(
        new Request("http://test/files/upload-complete", { method: "POST" }),
      );
      const ordinaryFileDelete = await server.server.fetch(
        new Request(`http://test/files/${FILE_ID}`, { method: "DELETE" }),
      );
      const unrelated = await server.server.fetch(new Request("http://test/projects", { method: "POST" }));

      expect(init.status).toBe(401);
      expect(complete.status).toBe(401);
      expect(chunkPut.status).toBe(401);
      expect(cancel.status).toBe(401);
      expect(retiredComplete.status).toBe(429);
      expect(ordinaryFileDelete.status).toBe(429);
      expect(unrelated.status).toBe(429);
    } finally {
      server.stop();
    }
  });
});
