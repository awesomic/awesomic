import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS,
  TURN_SETTLEMENT_STATES,
  TURN_SETTLEMENT_TERMINAL_STATES,
} from "../turn-settlement-store.ts";

const MIGRATION = readFileSync(join(import.meta.dir, "../../db/migrations/221-agent-turn-settlements.sql"), "utf8");
const ARCHIVE_MIGRATION = readFileSync(
  join(import.meta.dir, "../../db/migrations/224-agent-turn-settlement-archive.sql"),
  "utf8",
);
/** The trigger body, i.e. everything the archival transition is allowed to do. */
const ARCHIVE_FUNCTION_BODY = ARCHIVE_MIGRATION.split("AS $$")[1]?.split("$$;")[0] ?? "";

function checkedMembers(constraint: string): string[] {
  const block = MIGRATION.split(constraint)[1];
  const inClause = block?.match(/IN\s*\(([^)]*)\)/);
  if (!inClause?.[1]) return [];
  return [...inClause[1].matchAll(/'([^']*)'/g)].map((match) => match[1] as string);
}

describe("turn settlement migration parity", () => {
  test("the state CHECK lists exactly the TypeScript states", () => {
    expect(checkedMembers("agent_turn_settlements_state_check")).toEqual([...TURN_SETTLEMENT_STATES]);
  });

  test("terminal states are every state except the pending one", () => {
    expect([...TURN_SETTLEMENT_TERMINAL_STATES].sort()).toEqual(
      TURN_SETTLEMENT_STATES.filter((state) => state !== "settlement_pending").sort(),
    );
    // A turn stuck pending forever is the failure this table exists to remove,
    // so every non-pending state must be a real exit.
    expect(TURN_SETTLEMENT_TERMINAL_STATES).not.toContain("settlement_pending");
  });

  test("the persisted resume bound holds every attempt the claim can count", () => {
    expect(MIGRATION).toContain("resume_attempts BETWEEN 0 AND 1000");
    expect(MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS).toBeLessThanOrEqual(1000);
  });

  test("the archived state has a production writer", () => {
    // #1874: `archived` was in the CHECK constraint, in the TypeScript union and
    // in a green test, and no production code could reach it. A state written by
    // nothing should not exist, so the writer is asserted here rather than left
    // to a grep nobody runs.
    expect(TURN_SETTLEMENT_STATES).toContain("archived");
    expect(ARCHIVE_MIGRATION).toContain("CREATE TRIGGER trg_agent_sessions_archive_turn_settlements");
    expect(ARCHIVE_MIGRATION).toContain("AFTER UPDATE ON agent_sessions");
    expect(ARCHIVE_MIGRATION).toContain("WHEN (NEW.status = 'archived' AND OLD.status IS DISTINCT FROM 'archived')");
  });

  test("the archival transition holds no provider authority", () => {
    // #1801's hard gate applies to every path that settles a turn without the
    // provider. This one is a plpgsql trigger body: it can reach no token grant,
    // no admission ledger and no process, and the strongest form of that proof
    // is that it writes one table and nothing else.
    const statements = ARCHIVE_FUNCTION_BODY.match(/\b(UPDATE|INSERT INTO|DELETE FROM|COPY|SELECT)\b\s+\w+/g) ?? [];
    expect(statements).toEqual(["UPDATE agent_turn_settlements"]);
    // Only the pending row moves; a turn that already reported its own outcome
    // keeps it.
    expect(ARCHIVE_FUNCTION_BODY).toContain("state = 'settlement_pending'");
    for (const escapeHatch of ["dblink", "pg_read_file", "COPY", "pg_notify", "SECURITY DEFINER"]) {
      expect({ escapeHatch, present: ARCHIVE_MIGRATION.includes(escapeHatch) }).toEqual({
        escapeHatch,
        present: false,
      });
    }
  });

  test("turn identity and retention match the replay fence", () => {
    expect(MIGRATION).toContain("REFERENCES agent_sessions(id) ON DELETE CASCADE");
    expect(MIGRATION).toContain("PRIMARY KEY (session_id, turn_id)");
    // A settlement always knows which reply it owes, so a notice can be keyed to
    // the exact message rather than matched on text or timestamp.
    expect(MIGRATION).toContain("agent_turn_settlements_reply_known_check");
  });
});
