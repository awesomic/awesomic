import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  briefPreviewSql,
  lastMessagePreviewSql,
  TASK_BRIEF_PREVIEW_MAX_CHARS,
  TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS,
} from "../task-list-preview.ts";

describe("task-list preview bounds", () => {
  test("caps brief so a long first message cannot reach the client uncapped", () => {
    expect(briefPreviewSql("COALESCE(fm.content, '')")).toBe("left(COALESCE(fm.content, ''), 500)");
  });

  test("caps last_message with the same shape", () => {
    expect(lastMessagePreviewSql("candidate.text")).toBe("left(candidate.text, 200)");
  });

  test("brief headroom clears the 80 chars the UI renders after stripping markup", () => {
    // ui/src/lib/task-title.ts strips HTML/code fences BEFORE slicing to 80, so
    // a brief that opens with markup needs room or its title degrades to tags.
    expect(TASK_BRIEF_PREVIEW_MAX_CHARS).toBeGreaterThan(80);
  });

  test("bounds stay small enough that a heavy account cannot exhaust localStorage", () => {
    // Worst observed production account: 354 tasks. Two UTF-16 bytes per char
    // against a 5 MB per-origin budget shared with eleven other stores.
    const worstCaseBytes = 354 * (TASK_BRIEF_PREVIEW_MAX_CHARS + TASK_LAST_MESSAGE_PREVIEW_MAX_CHARS) * 2;
    expect(worstCaseBytes).toBeLessThan(1_000_000);
  });

  test("the agent still reads the user's full request, uncapped", () => {
    // The whole fix is safe only because the agent's brief.md comes from its own
    // query. If that path ever adopts the preview cap, a user's 2 MB spec would
    // silently reach the model truncated to 500 chars.
    const seed = readFileSync(new URL("../../agent/workspace-seed.ts", import.meta.url), "utf-8");
    expect(seed).toContain("async function loadTaskBrief");
    expect(seed).not.toContain("task-list-preview");
    expect(seed).not.toContain("briefPreviewSql");
  });
});
