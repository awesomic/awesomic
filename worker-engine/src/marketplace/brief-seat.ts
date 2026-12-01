// Not in the open-source edition. Private source: same path.
//
// Talent tasks are not in this edition: nobody holds a Marketplace seat, so nobody may send one.

/** Drop-in for the seat-check SQL fragment core selects as `can_send_talent_tasks`. */
export const CAN_SEND_TALENT_TASKS_SQL = "FALSE";

export async function canSendTalentTasks(..._args: unknown[]): Promise<boolean> {
  return false;
}
