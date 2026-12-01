import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readUploadChunkBody, UPLOAD_CHUNK_BYTES, uploadInitPayload } from "../upload-chunks.ts";

test("upload init exposes only the chunk contract after client migration", () => {
  const fileId = "11111111-1111-4111-8111-111111111111";
  expect(
    uploadInitPayload(fileId, {
      id: "22222222-2222-4222-8222-222222222222",
      file_id: fileId,
      project_id: "33333333-3333-4333-8333-333333333333",
      uploader_id: "44444444-4444-4444-8444-444444444444",
      declared_size_bytes: 12,
      acknowledged_bytes: 4,
      next_index: 1,
      chunk_bytes: 8,
      state: "uploading",
      error_code: null,
      expires_at: new Date(),
    }),
  ).toEqual({
    file_id: fileId,
    upload: { chunk_bytes: 8, next_index: 1, next_offset: 4, state: "uploading" },
  });
});

describe("bounded upload chunk reader", () => {
  test("returns exact bytes and a server-computed digest", async () => {
    const bytes = new TextEncoder().encode("bounded");
    const result = await readUploadChunkBody(new Request("http://local", { method: "PUT", body: bytes }), bytes.length);
    expect(result).toEqual({
      bytes,
      digest: createHash("sha256").update(bytes).digest("hex"),
    });
  });

  test("rejects a short final body", async () => {
    const result = await readUploadChunkBody(
      new Request("http://local", {
        method: "PUT",
        body: new Uint8Array([1, 2]),
      }),
      3,
    );
    expect(result).toEqual({ error: "chunk_size_mismatch" });
  });

  test("cancels as soon as the stream crosses the exact allowance", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(UPLOAD_CHUNK_BYTES));
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const result = await readUploadChunkBody(
      new Request("http://local", { method: "PUT", body: stream }),
      UPLOAD_CHUNK_BYTES,
    );
    expect(result).toEqual({ error: "chunk_too_large" });
    expect(cancelled).toBe(true);
  });
});
