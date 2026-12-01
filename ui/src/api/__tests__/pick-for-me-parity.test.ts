import { expect, test } from "bun:test";
import {
  MAX_COLOR_NAME_CHARS as WORKER_MAX_COLOR_NAME_CHARS,
  MAX_PALETTE_COLORS as WORKER_MAX_PALETTE_COLORS,
  PALETTE_ENTRY_PATTERN as WORKER_PALETTE_ENTRY_PATTERN,
  PICK_FOR_ME_LABEL as WORKER_PICK_FOR_ME_LABEL,
} from "../../../../worker-engine/src/shared/types/brief-plan.ts";
import { MAX_COLOR_NAME_CHARS, MAX_PALETTE_COLORS, PALETTE_ENTRY_PATTERN, PICK_FOR_ME_LABEL } from "../brief-planner";

test("the UI reads the planner's palette option by the worker's own prefix (#4879)", () => {
  expect(PICK_FOR_ME_LABEL).toBe(WORKER_PICK_FOR_ME_LABEL);
});

test("the UI parses a palette with the worker's own grammar and bounds", () => {
  expect(PALETTE_ENTRY_PATTERN.source).toBe(WORKER_PALETTE_ENTRY_PATTERN.source);
  expect(PALETTE_ENTRY_PATTERN.flags).toBe(WORKER_PALETTE_ENTRY_PATTERN.flags);
  expect(MAX_PALETTE_COLORS).toBe(WORKER_MAX_PALETTE_COLORS);
  expect(MAX_COLOR_NAME_CHARS).toBe(WORKER_MAX_COLOR_NAME_CHARS);
});
