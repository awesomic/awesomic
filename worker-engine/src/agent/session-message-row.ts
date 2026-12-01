import { elideInlineImageData, truncateLargeToolInput } from "@/agent/transcript-media.ts";
import type { AgentEventEnvelope, MessageAuthorPayload } from "@/shared/types/events.ts";

export interface AgentMessageRow {
  id: string;
  session_id: string;
  seq: string | number;
  role: string;
  message_type: string;
  content: unknown;
  parent_id: string | null;
  subagent_id: string | null;
  created_at: Date;
  author_id?: string | null;
  author_email?: string | null;
  author_name?: string | null;
  author_avatar_url?: string | null;
  terminal_equivalent?: boolean;
}

function parseContent(raw: unknown): AgentEventEnvelope["content"] {
  // Bun.sql / pg both return JSONB as JS objects, BUT migrations 050+
  // showed cases where a TEXT column round-trips as a string. Guard.
  if (typeof raw === "string") return JSON.parse(raw) as AgentEventEnvelope["content"];
  return raw as AgentEventEnvelope["content"];
}

export function rowToEnvelope(row: AgentMessageRow): AgentEventEnvelope {
  const content = parseContent(row.content);
  // Elide inline base64 screenshots from already-persisted rows on replay so
  // pre-fix heavy transcripts load fast without a migration (transcript-media.ts).
  if (content.type === "tool_result") {
    content.output = elideInlineImageData(content.output);
  }
  if (content.type === "tool_use") {
    content.input = truncateLargeToolInput(content.input);
  }
  if (content.type === "message" && content.role === "user" && content.author === undefined) {
    const author = authorFromRow(row);
    if (author) content.author = author;
  }
  return {
    id: row.id,
    session_id: row.session_id,
    seq: typeof row.seq === "string" ? Number(row.seq) : row.seq,
    role: row.role as AgentEventEnvelope["role"],
    message_type: row.message_type as AgentEventEnvelope["message_type"],
    content,
    parent_id: row.parent_id,
    subagent_id: row.subagent_id,
    created_at: row.created_at,
  };
}

function authorFromRow(row: AgentMessageRow): MessageAuthorPayload | null {
  if (!row.author_id) return null;
  return {
    id: row.author_id,
    email: row.author_email ?? "",
    name: row.author_name ?? "",
    avatarUrl: row.author_avatar_url ?? null,
  };
}
