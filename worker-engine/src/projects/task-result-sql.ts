/**
 * Whether an Agent task, aliased `t`, has a result for its person: it settled
 * (completed, or review for an assigned one) with an answer from the agent. The
 * lifecycle emails' went-quiet step and the sales digest (#4888) read the same rule.
 */
export function agentTaskHasResultSql(t: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(t)) throw new Error("Invalid task SQL alias");
  return `(${t}.status IN ('completed', 'review') AND EXISTS (
    SELECT 1 FROM agent_sessions s JOIN agent_messages m ON m.session_id = s.id
     WHERE s.task_id = ${t}.id AND m.role = 'assistant' AND m.message_type = 'message'))`;
}
