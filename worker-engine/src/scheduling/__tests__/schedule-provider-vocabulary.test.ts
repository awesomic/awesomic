/**
 * Every door that lets someone schedule a turn must offer the same providers.
 *
 * `SCHEDULE_PROVIDERS` is projected from the capability catalog so it gains a
 * provider "with no second edit to forget". The agent-facing tools forgot
 * anyway: `agent/capabilities/schedule-tool.ts` and `tools/mcp-schedule.ts`
 * each carried their own `["claude","codex","opencode"]` literal, authored
 * before Cursor existed.
 *
 * The result was a split product surface. `POST /scheduled-runs` accepted
 * `provider: "cursor"`; asking the in-chat agent to schedule the same thing
 * failed schema validation. And it was self-contradicting: the sibling `model`
 * field is free-form and `normalizeScheduleModelConfig` infers the provider
 * from the model id, so omitting the blocked field produced the exact route the
 * enum claimed to forbid.
 *
 * This pins the property rather than the line: no source file may hand-write a
 * schedule-provider list that disagrees with the catalog projection.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SCHEDULE_PROVIDERS, SCHEDULE_PROVIDERS_ENUM } from "../model-config.ts";

const AGENT_FACING_SCHEDULE_TOOLS = [
  "../../agent/capabilities/schedule-tool.ts",
  "../../tools/mcp-schedule.ts",
] as const;

describe("schedule provider vocabulary", () => {
  test("is projected from the catalog and includes every routable provider", () => {
    expect([...SCHEDULE_PROVIDERS].sort()).toEqual(["claude", "codex", "cursor", "opencode"]);
    expect([...SCHEDULE_PROVIDERS_ENUM].sort()).toEqual([...SCHEDULE_PROVIDERS].sort());
  });

  test("no agent-facing schedule tool hand-writes its own provider list", () => {
    for (const relative of AGENT_FACING_SCHEDULE_TOOLS) {
      const source = readFileSync(new URL(relative, import.meta.url).pathname, "utf8");
      // A literal provider enum here is the defect: it is a second vocabulary
      // that cannot learn about a new provider.
      const handWritten = [...source.matchAll(/z\.enum\(\[\s*"(?:claude|codex|opencode|cursor)"[^\]]*\]\)/g)];
      expect({ file: relative, handWrittenEnums: handWritten.length }).toEqual({
        file: relative,
        handWrittenEnums: 0,
      });
      expect({ file: relative, usesCanonical: source.includes("SCHEDULE_PROVIDERS_ENUM") }).toEqual({
        file: relative,
        usesCanonical: true,
      });
    }
  });
});
