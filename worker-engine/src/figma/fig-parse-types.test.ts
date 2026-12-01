import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FIGMA_PARSE_STATUS, FIGMA_PARSE_STATUS_KEY } from "./fig-parse-types.ts";

describe("FIGMA_PARSE_STATUS", () => {
  test("exposes the four lifecycle values", () => {
    expect(FIGMA_PARSE_STATUS).toEqual({
      QUEUED: "queued",
      RUNNING: "running",
      DONE: "done",
      FAILED: "failed",
    });
    expect(FIGMA_PARSE_STATUS_KEY).toBe("figma_parse_status");
  });

  // The claim query keeps `= 'queued'` inline so the partial index (migration
  // 149) matches; this pins the literal to the constant so they can't drift.
  test("worker claim predicate literal matches QUEUED", () => {
    const worker = readFileSync(join(import.meta.dir, "fig-parse-worker.ts"), "utf8");
    expect(worker).toContain(`'figma_parse_status' = '${FIGMA_PARSE_STATUS.QUEUED}'`);
    expect(worker).toContain('from "./fig-parse-types.ts"');
  });

  test("producer no longer hard-codes the queued jsonb literal", () => {
    const producer = readFileSync(join(import.meta.dir, "../project-files/upload-chunk-worker.ts"), "utf8");
    expect(producer).toContain("FIGMA_PARSE_STATUS.QUEUED");
    expect(producer).not.toContain(`'"queued"'`);
  });
});
