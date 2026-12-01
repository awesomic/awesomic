import type { PoolClient } from "pg";
import { type AgentSessionPurpose, assertSourcePurposeProfile } from "@/agent/execution-profile.ts";
import { billingHoldConflict, TaskNotHeldError, talentTaskOnHoldConflict } from "@/agent/task-billing-hold.ts";
import { resolveWorkspacePathForTask } from "@/agent/workspace.ts";
import type { TaskSource } from "@/marketplace/source-guard.ts";
import { DatabaseError } from "@/shared/index.ts";
import { assertProjectWorkspaceRolloutAdmissionAllowed } from "@/workspace-rollout/workspace-project-rollout-state.ts";

export interface LockedAgentSessionWorkspaceAuthority {
  task: { id: string; status: string; holdReason: string | null; projectId: string | null; source: TaskSource };
  cwdPath: string;
}

/**
 * Locks project then task, validates rollout authority, and derives the only
 * cwd a new session claim may persist. Callers own the surrounding transaction.
 *
 * A task on billing hold refuses here, under the task lock: a message, a comment, a
 * schedule and a retry all claim through this lock, so none starts a task waiting for
 * a plan. A project-chat post enqueues without a claim and checks the hold itself
 * (`projects/project-chats.ts`); `chk_tasks_hold_reason` refuses any status write
 * that would run a held task. Start task's claim is the one that may take it, and it
 * clears the hold in the same transaction (`claimAgentSessionForTurn`).
 *
 * A Talent task its client put On hold refuses here too. Only a draft brief is ever a held
 * `human` task with turns (a sent task's status follows the Marketplace, which never writes
 * `on_hold`), so this keeps the brief assistant still until the client resumes it. An AI task
 * is different on purpose: a message there is how a person resumes it (`agent-task-move.ts`).
 */
export async function lockAgentSessionWorkspaceAuthority(
  client: Pick<PoolClient, "query">,
  input: {
    taskId: string;
    requestedCwdPath: string;
    artifactsRoot?: string;
    purpose?: AgentSessionPurpose;
    /** Start task only: the claim that releases the billing hold may take a held task. */
    releasesBillingHold?: boolean;
  },
): Promise<LockedAgentSessionWorkspaceAuthority> {
  const taskAuthority = await client.query<{ project_id: string | null }>(
    `SELECT project_id FROM tasks WHERE id = $1`,
    [input.taskId],
  );
  const authorityRow = taskAuthority.rows[0];
  if (!authorityRow) throw new DatabaseError(`Task ${input.taskId} missing while claiming agent_session`);

  if (authorityRow.project_id) {
    const project = await client.query<{ id: string }>(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [
      authorityRow.project_id,
    ]);
    if (!project.rows[0]) throw new DatabaseError(`Project authority missing while claiming task ${input.taskId}`);
    await assertProjectWorkspaceRolloutAdmissionAllowed(client, authorityRow.project_id);
  }

  const task = await client.query<{
    id: string;
    status: string;
    project_id: string | null;
    source: TaskSource;
    hold_reason: string | null;
  }>(`SELECT id, status, project_id, source, hold_reason FROM tasks WHERE id = $1 FOR UPDATE`, [input.taskId]);
  const taskRow = task.rows[0];
  if (!taskRow) throw new DatabaseError(`Task ${input.taskId} missing while claiming agent_session`);
  if (taskRow.hold_reason !== null && input.releasesBillingHold !== true) throw billingHoldConflict();
  // Start task's claim only ever takes a held task; a hold another claim cleared is not this one's.
  if (taskRow.hold_reason === null && input.releasesBillingHold === true) throw new TaskNotHeldError();
  if (taskRow.source === "human" && taskRow.status === "on_hold" && taskRow.hold_reason === null)
    throw talentTaskOnHoldConflict();
  if (taskRow.project_id !== authorityRow.project_id) {
    throw new DatabaseError(`Task ${input.taskId} project authority changed while claiming agent_session`);
  }
  const purpose = input.purpose ?? "task_execution";
  assertSourcePurposeProfile({ source: taskRow.source, purpose, profile: purpose });

  return {
    task: {
      id: taskRow.id,
      status: taskRow.status,
      holdReason: taskRow.hold_reason,
      projectId: taskRow.project_id,
      source: taskRow.source,
    },
    cwdPath:
      purpose === "human_briefing"
        ? input.requestedCwdPath
        : authorityRow.project_id
          ? await resolveWorkspacePathForTask(client as never, input.taskId, input.artifactsRoot)
          : input.requestedCwdPath,
  };
}
