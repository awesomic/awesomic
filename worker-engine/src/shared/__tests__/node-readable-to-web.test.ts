import { describe, expect, test } from "bun:test";
import { createReadStream, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeReadableToWeb } from "../node-readable-to-web.ts";

function bigFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "node-readable-to-web-"));
  const path = join(dir, "big.bin");
  writeFileSync(path, Buffer.alloc(4 * 1024 * 1024, 7));
  return path;
}

function settle(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("nodeReadableToWeb", () => {
  test("streams every byte when read to the end", async () => {
    const path = bigFile();
    const body = await new Response(nodeReadableToWeb(createReadStream(path))).arrayBuffer();
    expect(body.byteLength).toBe(4 * 1024 * 1024);
  });

  test("a consumer that cancels early does not throw and closes the file", async () => {
    const uncaught: unknown[] = [];
    const onError = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", onError);
    try {
      const source = createReadStream(bigFile());
      const reader = nodeReadableToWeb(source).getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      await reader.cancel();
      await settle();
      expect(source.destroyed).toBe(true);
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onError);
    }
  });

  test("a read error reaches the consumer instead of escaping", async () => {
    const source = createReadStream(join(tmpdir(), "node-readable-to-web-missing", "nope.bin"));
    await expect(new Response(nodeReadableToWeb(source)).arrayBuffer()).rejects.toThrow();
  });
});
