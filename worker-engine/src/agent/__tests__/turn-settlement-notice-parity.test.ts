/**
 * Parity guard for the settlement-notice wire enums, mirrored by hand in
 * `ui/src/api/task-conversation.ts` — the same duplicated-mirror pattern as
 * `AGENT_TURN_FAILURE_CAUSES`.
 *
 * The UI parses the transcript with `v.strictObject` and `v.picklist`, so a
 * value the worker sends but the mirror does not list rejects the whole message
 * item — the reply disappears, not just its notice. Editing one copy without
 * the other has to fail here.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  WORKSPACE_BRIDGE_FAILURE_REASONS,
  WORKSPACE_BRIDGE_PHASES,
  WORKSPACE_BRIDGE_SECONDARY_ACTIONS,
} from "@/sandbox/bridge-diagnosis.ts";
import {
  TURN_SETTLEMENT_NOTICE_STATES,
  TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT,
  TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT,
} from "../turn-settlement-notice.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..");
const UI_TASK_CONVERSATION_PATH = join(REPO_ROOT, "ui", "src", "api", "task-conversation.ts");
const UI_SOURCE = readFileSync(UI_TASK_CONVERSATION_PATH, "utf-8");

function extractConstArray(constName: string): string[] {
  const marker = `export const ${constName} = [`;
  const start = UI_SOURCE.indexOf(marker);
  if (start === -1) throw new Error(`missing "${constName}" in ${UI_TASK_CONVERSATION_PATH}`);
  const end = UI_SOURCE.indexOf("] as const", start);
  if (end === -1) throw new Error(`unterminated "${constName}" array in ${UI_TASK_CONVERSATION_PATH}`);
  return [...UI_SOURCE.slice(start + marker.length, end).matchAll(/"([a-z_]+)"/g)].map((match) => match[1] as string);
}

function extractConstNumber(constName: string): number {
  const match = UI_SOURCE.match(new RegExp(`export const ${constName} = (\\d+);`));
  if (!match?.[1]) throw new Error(`missing numeric "${constName}" in ${UI_TASK_CONVERSATION_PATH}`);
  return Number(match[1]);
}

describe("settlement notice wire parity", () => {
  test("the UI mirrors the notice states exactly", () => {
    expect(extractConstArray("TURN_SETTLEMENT_NOTICE_STATES")).toEqual([...TURN_SETTLEMENT_NOTICE_STATES]);
  });

  test("the UI mirrors the bridge phases exactly", () => {
    expect(extractConstArray("WORKSPACE_BRIDGE_PHASES")).toEqual([...WORKSPACE_BRIDGE_PHASES]);
  });

  test("the UI mirrors the bridge failure reasons exactly", () => {
    expect(extractConstArray("WORKSPACE_BRIDGE_FAILURE_REASONS")).toEqual([...WORKSPACE_BRIDGE_FAILURE_REASONS]);
  });

  test("the UI mirrors the secondary actions exactly", () => {
    expect(extractConstArray("WORKSPACE_BRIDGE_SECONDARY_ACTIONS")).toEqual([...WORKSPACE_BRIDGE_SECONDARY_ACTIONS]);
  });

  test("the UI mirrors the public path sample boundary exactly", () => {
    expect(extractConstNumber("TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT")).toBe(
      TURN_SETTLEMENT_PUBLIC_PATH_SAMPLE_LIMIT,
    );
  });

  test("the UI mirrors the public skip-group boundary exactly", () => {
    expect(extractConstNumber("TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT")).toBe(TURN_SETTLEMENT_PUBLIC_SKIP_GROUP_LIMIT);
  });

  /**
   * The notice is snake_case on the wire and camelCase in the UI, converted
   * once in `api/case.ts`. `support_id` is the only field that changes shape,
   * so it is the one a hand-written mirror gets wrong.
   */
  test("the UI reads the support id under its converted name", () => {
    expect(UI_SOURCE).toContain("supportId: v.nullable(v.string())");
    expect(UI_SOURCE).not.toContain("support_id:");
  });
});
