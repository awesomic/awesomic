// Not in the open-source edition. Private source: same path.
// The open-source edition has no Marketplace talent chats and no platform-admin payer rule, so a
// turn's team is simply its chat's team.
import {
  AGENT_MESSAGE_PAYER_TEAM_FIELD,
  type AgentMessageExecutionContext,
} from "@/agent/message-execution-context.ts";

/**
 * The paying team as SQL: the chat's own team. `task` is the SQL alias of the chat's `tasks` row.
 * The sender and turn expressions stay referenced (each answer is the same) so every caller's
 * bound parameters keep a type.
 */
export function turnPayerTeamIdSql(task: string, actor: string, turnMessage?: string): string {
  const turn = turnMessage ? ` AND (${turnMessage})::uuid IS NULL` : "";
  return `(CASE WHEN (${actor})::uuid IS NULL${turn} THEN ${task}.team_id ELSE ${task}.team_id END)`;
}

/** The paying team for one chat and sender: the chat's own team (no read). */
export async function resolveTurnPayerTeamId(
  _pool: unknown,
  chat: { taskId: string; teamId: string | null },
  _actorUserId: string,
  _turnMessageId?: string,
): Promise<string | null> {
  return chat.teamId;
}

/** The execution-context fragment admission records: the turn's paying team, when the chat has one. */
export function admittedPayerTeam(
  payerTeamId: string | null | undefined,
): Pick<AgentMessageExecutionContext, typeof AGENT_MESSAGE_PAYER_TEAM_FIELD> {
  return payerTeamId ? { [AGENT_MESSAGE_PAYER_TEAM_FIELD]: payerTeamId } : {};
}
