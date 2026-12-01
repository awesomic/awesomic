import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT,
  WORKSPACE_BRIDGE_DIRECTIONS,
  WORKSPACE_BRIDGE_FAILURE_REASONS,
  WORKSPACE_BRIDGE_PHASES,
  WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT,
  WORKSPACE_BRIDGE_SECONDARY_ACTIONS,
} from "../bridge-diagnosis.ts";

const MIGRATION = readFileSync(
  join(import.meta.dir, "../../db/migrations/219-agent-turn-bridge-diagnoses.sql"),
  "utf8",
);

/**
 * Every migration that defines one of this table's CHECK constraints, oldest
 * first.
 *
 * A constraint is not owned by the migration that created it — 225 replaces two
 * of them. Reading only 219 would compare the TypeScript enums against a
 * constraint the database no longer has, which is this parity test's own failure
 * mode inverted. Append here whenever a migration touches one.
 */
const CONSTRAINT_SOURCES = [
  "219-agent-turn-bridge-diagnoses.sql",
  "225-bridge-diagnosis-runtime-replaced.sql",
  "247-bridge-diagnosis-count-bound-4gib.sql",
  "407-bridge-diagnosis-workspace-empty.sql",
].map((file) => readFileSync(join(import.meta.dir, "../../db/migrations", file), "utf8"));

/**
 * Pull the quoted members out of the EFFECTIVE `CHECK (... col IN ('a','b'))` —
 * the last definition across the ordered migrations. A `DROP CONSTRAINT` names
 * the constraint too, so only an occurrence followed by `CHECK (` counts.
 */
function checkedMembers(constraint: string): string[] {
  for (const source of [...CONSTRAINT_SOURCES].reverse()) {
    const blocks = source.split(constraint).slice(1).reverse();
    for (const block of blocks) {
      const inClause = block.match(/^\s*CHECK\s*\([\s\S]*?IN\s*\(([^)]*)\)/);
      if (inClause?.[1]) return [...inClause[1].matchAll(/'([^']*)'/g)].map((match) => match[1] as string);
    }
  }
  return [];
}

/**
 * The body of the EFFECTIVE `CHECK (...)` for a named constraint — the last
 * definition across the ordered migrations. Same last-definition-wins scan as
 * `checkedMembers`, but for a bound expression rather than an `IN (...)` list:
 * 247 replaces the count bound 219 first defined, so reading only 219 would
 * compare the builder's clamp against a bound the database no longer has.
 */
function effectiveCheck(constraint: string): string {
  for (const source of [...CONSTRAINT_SOURCES].reverse()) {
    const blocks = source.split(constraint).slice(1).reverse();
    for (const block of blocks) {
      if (/^\s*CHECK\s*\(/.test(block)) return block;
    }
  }
  return "";
}

describe("bridge diagnosis migration parity", () => {
  test("the direction, phase, and reason CHECK constraints list exactly the TypeScript members", () => {
    expect(checkedMembers("agent_turn_bridge_diagnoses_direction_check")).toEqual([...WORKSPACE_BRIDGE_DIRECTIONS]);
    expect(checkedMembers("agent_turn_bridge_diagnoses_phase_check")).toEqual([...WORKSPACE_BRIDGE_PHASES]);
    expect(checkedMembers("agent_turn_bridge_diagnoses_reason_check")).toEqual([...WORKSPACE_BRIDGE_FAILURE_REASONS]);
  });

  test("the secondary action CHECK stays a closed list that excludes every primary reason", () => {
    const members = checkedMembers("agent_turn_bridge_diagnoses_secondary_action_check");
    expect(members).toEqual([...WORKSPACE_BRIDGE_SECONDARY_ACTIONS]);
    for (const member of members) {
      expect(WORKSPACE_BRIDGE_FAILURE_REASONS as readonly string[]).not.toContain(member);
    }
  });

  test("the persisted bounds match the bounds the builder clamps to", () => {
    // The count ceiling is the EFFECTIVE one — 247 raised it to the 4 GiB clamp,
    // so a future constant raise still fails this unless a migration matches it.
    expect(effectiveCheck("agent_turn_bridge_diagnoses_counts_bounded_check")).toContain(
      `BETWEEN 0 AND ${WORKSPACE_BRIDGE_DIAGNOSIS_MAX_COUNT}`,
    );
    // The secondary-action ceiling still lives only in 219 and is unchanged.
    expect(MIGRATION).toContain(`secondary_count BETWEEN 0 AND ${WORKSPACE_BRIDGE_SECONDARY_ACTION_MAX_COUNT}`);
  });

  test("the table carries no free-text column that could absorb a path or an exception", () => {
    // support_id is the single TEXT column that is not an enum, and it is
    // constrained to opaque hex.
    const textColumns = [...MIGRATION.matchAll(/^\s{2}(\w+) TEXT\b/gm)].map((match) => match[1] as string);
    expect(textColumns.sort()).toEqual(["direction", "phase", "reason", "secondary_action", "support_id"]);
    expect(MIGRATION).toContain("support_id ~ '^[0-9a-f]{16}$'");
  });

  test("retention follows the owning session and turn identity matches the replay fence", () => {
    expect(MIGRATION).toContain("REFERENCES agent_sessions(id) ON DELETE CASCADE");
    expect(MIGRATION).toContain("PRIMARY KEY (session_id, turn_id)");
  });
});
