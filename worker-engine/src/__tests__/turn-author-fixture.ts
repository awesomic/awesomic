/**
 * Fake-pool answers for `resolveTurnActor`: the turn's persisted user message
 * (whose server-written `author` is the actor) and that user's roles. Unit
 * tests with a hand-rolled pool call this first and fall through on null.
 */
export function turnAuthorQueryRows(
  sql: string,
  turn: {
    taskId: string;
    sessionId: string;
    messageId: string;
    authorId: string | null;
    userRole?: string;
    teamRole?: string | null;
  },
): { rows: Record<string, unknown>[] } | null {
  if (/FROM agent_messages am/.test(sql) && /JOIN agent_sessions s/.test(sql)) {
    return {
      rows: [
        {
          id: turn.messageId,
          session_id: turn.sessionId,
          task_id: turn.taskId,
          role: "user",
          message_type: "message",
          content: {
            type: "message",
            role: "user",
            text: "Turn message",
            ...(turn.authorId ? { author: { id: turn.authorId, email: "sender@example.test", name: "Sender" } } : {}),
          },
        },
      ],
    };
  }
  if (/FROM users u/.test(sql) && /LEFT JOIN memberships m/.test(sql)) {
    return {
      rows: [{ user_role: turn.userRole ?? "user", team_role: turn.teamRole === undefined ? "member" : turn.teamRole }],
    };
  }
  return null;
}
