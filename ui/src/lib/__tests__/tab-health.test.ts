import { describe, expect, test } from "bun:test";
import { tabHealthAttributes } from "../tab-health";

const READING = {
  jsHeapUsedBytes: 734_003_200,
  domNodes: 61_234,
  mountedTabs: 5,
  iframes: 2,
  longTaskMs: 1_234.6,
  windowMs: 60_000.4,
  hidden: false,
};

describe("tabHealthAttributes", () => {
  test("reports heap in whole MB and rounds the timings", () => {
    expect(tabHealthAttributes(READING)).toEqual({
      js_heap_mb: 700,
      dom_nodes: 61_234,
      mounted_tabs: 5,
      iframes: 2,
      long_task_ms: 1_235,
      window_ms: 60_000,
      hidden: false,
    });
  });

  test("leaves out readings the browser cannot take instead of reporting zero", () => {
    const attributes = tabHealthAttributes({ ...READING, jsHeapUsedBytes: null, longTaskMs: null, hidden: true });
    expect(attributes).not.toHaveProperty("js_heap_mb");
    expect(attributes).not.toHaveProperty("long_task_ms");
    expect(attributes.hidden).toBe(true);
  });
});
