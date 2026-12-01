import { describe, expect, test } from "bun:test";
import {
  uploadChunkAdmissionLimit,
  withAuthenticatedUploadChunkAdmission,
} from "./authenticated-upload-chunk-admission.ts";

describe("authenticated upload chunk admission", () => {
  test("derives five-session capacity including three retries after each initial attempt", () => {
    expect(
      uploadChunkAdmissionLimit({ maxActiveUploads: 5, maxUploadBytes: 2 * 1024 ** 3, chunkBytes: 4 * 1024 ** 2 }),
    ).toBe(10_240);
  });

  test("keys by authenticated user, ignores spoofed headers, and rejects before handler work", async () => {
    const counts = new Map<string, number>();
    let handlerCalls = 0;
    const wrapped = withAuthenticatedUploadChunkAdmission(
      {
        check: async (key) => {
          const next = (counts.get(key) ?? 0) + 1;
          counts.set(key, next);
          return next > 2 ? new Response(null, { status: 429 }) : null;
        },
      },
      async () => {
        handlerCalls += 1;
        return new Response(null, { status: 204 });
      },
    );
    const request = (spoof: string) =>
      new Request("http://test/chunk", { headers: { "x-real-ip": spoof, "x-forwarded-for": spoof } });
    expect((await wrapped(request("one"), { userId: "user-a" } as never)).status).toBe(204);
    expect((await wrapped(request("two"), { userId: "user-a" } as never)).status).toBe(204);
    expect((await wrapped(request("three"), { userId: "user-a" } as never)).status).toBe(429);
    expect((await wrapped(request("three"), { userId: "user-b" } as never)).status).toBe(204);
    expect(handlerCalls).toBe(3);
    expect([...counts.keys()]).toEqual(["user-a", "user-b"]);
  });
});
