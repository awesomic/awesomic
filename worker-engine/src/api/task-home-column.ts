/**
 * A person choosing an agent task's column on the My Tasks board.
 *
 * The column lives in `tasks.status` alone, the one field both the agent and a person write.
 * A person never writes `running`: the engine reads it as "a turn is in flight". Their choice
 * holds until the agent works again (`agent/task-status-sync.ts`,
 * `sessionTaskStatusWriteGuardSql`), and the board reads it back through
 * `agentTaskColumn` (`marketplace/home-projection.ts`).
 */

import type { TaskStatus } from "@/api/task-db.ts";
import type { HomeColumn } from "@/marketplace/types.ts";

const PERSON_TASK_STATUS: Readonly<Record<HomeColumn, TaskStatus>> = {
  on_hold: "on_hold",
  active: "review",
  done: "completed",
};

/** The `tasks.status` a person's column choice writes. */
export function personTaskStatusForColumn(column: HomeColumn): TaskStatus {
  return PERSON_TASK_STATUS[column];
}

/**
 * Whether choosing this column stops a live turn. On hold and Done mean "stop working on
 * it", and a turn left alive would keep spending tokens on a task nobody waits for. Active
 * never starts one: resuming is what sending a new message does.
 */
export function columnStopsAgent(column: HomeColumn): boolean {
  return column !== "active";
}
