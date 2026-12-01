import { CAPABILITY_ROWS, type CapabilityRow } from "@/agent/model-capabilities/catalog.ts";
import {
  isModelAllowedForTeam,
  readTeamModelAllowlistForTeam,
} from "@/agent/model-capabilities/team-model-allowlist.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { canEditChat, chatVisibleToUserSql, liveGroupProjectId } from "@/projects/chat-access.ts";
import type { MentionCandidate } from "@/shared/types/chat-v1.ts";
import { loadChatForPerson } from "./messages.ts";

const PROVIDER_WORDS: Readonly<Record<string, string>> = {
  claude: "claude code anthropic",
  codex: "codex openai gpt",
  cursor: "cursor",
  opencode: "opencode",
};

/** Whether `@<search>` names this agent: "agent", the provider ("claude", "Claude Code"), the model id or its name. */
export function agentMatchesMention(
  model: Pick<CapabilityRow, "provider" | "id" | "displayName">,
  search: string,
): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  const haystack =
    `agent agents ${model.provider} ${PROVIDER_WORDS[model.provider] ?? ""} ${model.id} ${model.displayName}`.toLowerCase();
  return haystack.includes(needle);
}

export async function listMentionCandidates(
  pool: Pick<PgPool, "query">,
  ctx: AuthContext,
  chatId: string,
  q = "",
): Promise<MentionCandidate[]> {
  const chat = await loadChatForPerson(pool, ctx, chatId);
  const visible = chatVisibleToUserSql("chat", "$4").replaceAll("$4", "u.id");
  const users = await pool.query<{ id: string; name: string; avatar_url: string | null }>(
    `SELECT u.id,COALESCE(u.name,'Former member') AS name,u.avatar_url
      FROM tasks chat JOIN task_members member ON member.task_id=COALESCE(chat.parent_task_id,chat.id)
      JOIN users u ON u.id=member.user_id WHERE chat.id=$1 AND member.left_at IS NULL
      AND u.id<>$2 AND ($3='' OR strpos(lower(u.name),lower($3))>0) AND ${visible}
      ORDER BY lower(u.name),u.id LIMIT 50`,
    [chatId, ctx.userId, q.slice(0, 120)],
  );
  const result: MentionCandidate[] = users.rows.map((user) => ({
    kind: "person",
    id: user.id,
    name: user.name,
    avatar_url: user.avatar_url,
  }));
  if (chat.kind === "dm") return result;
  // A group without a project still lists agents: calling one is how members connect a project.
  const editable =
    chat.kind === "group_chat" && !(await liveGroupProjectId(pool, chat)) ? true : await canEditChat(pool, chat, ctx);
  const allowlist = chat.teamId ? await readTeamModelAllowlistForTeam(pool, chat.teamId, ctx.userId) : null;
  const search = q.toLowerCase();
  for (const model of CAPABILITY_ROWS) {
    if (!model.selectable || !agentMatchesMention(model, search)) continue;
    const modelAllowed = isModelAllowedForTeam(allowlist, model.id);
    result.push({
      kind: "agent",
      provider: model.provider,
      model: model.id,
      allowed: editable && modelAllowed,
      ...(!editable ? { reason: "VIEW_ONLY" } : !modelAllowed ? { reason: "AGENT_NOT_ALLOWED" } : {}),
    });
  }
  return result;
}
