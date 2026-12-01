// Not in the open-source edition. Private source: same path.
// Chats never run in Vercel sandboxes here. Eviction still revokes the chats' proxy tokens and then
// answers "disabled", exactly as the private code does with USE_VERCEL_SANDBOX off.
import { revokeSandboxTokensForRunScopes } from "./proxy/tokens.ts";

export async function evictVercelChatSessions(input: {
  taskId: string;
  projectId?: string | null;
  sandboxName: string;
  sessionIds: readonly string[];
}): Promise<"evicted" | "not_running" | "disabled"> {
  await revokeSandboxTokensForRunScopes(input.sessionIds);
  return "disabled";
}

export async function stopVercelProjectAppLane(_projectId: string): Promise<"evicted" | "not_running" | "disabled"> {
  return "disabled";
}
