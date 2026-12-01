/** Frozen wire contracts for Chat v1. Additive changes only after S01. */
export type ChatKind = "agent" | "group_chat" | "dm" | "thread";
export type NotifyLevel = "all" | "mentions" | "off";
export type RunStatus = "working" | "needs_input" | "done" | "failed";
/** Machine-readable error-envelope cause; the database validates its slug format. */
export type RunCause = string | null;
export type PersonAuthor = { kind: "person"; id: string; name: string; avatar_url: string | null };
export type AgentAuthor = { kind: "agent"; provider: string; model: string };
export type SystemEvent = {
  event: "created" | "joined" | "left" | "tracked" | "project_connected" | "project_disconnected";
  user_ids: string[];
  invited_by?: string;
  by?: string;
  /** Set on project_connected: the project the group's agent runs now work in. */
  project_id?: string;
  project_name?: string;
};
export type RunSummary = {
  task_id: string;
  status: RunStatus;
  cause: RunCause;
  steps: number;
  agent: { provider: string; model: string };
  pending_questions: number;
  turn_author_id: string | null;
  for_you: boolean;
  started_at: string;
  settled_at: string | null;
  rev: number;
};
export type Msg = {
  id: string;
  chat_id: string;
  source: "person" | "agent" | "system";
  author: PersonAuthor | AgentAuthor | null;
  body: string;
  mentions: { user_id: string; name: string }[];
  created_at: string;
  edited_at: string | null;
  deleted: boolean;
  system?: SystemEvent;
  thread?: { id: string; run: RunSummary | null };
  /** Project files attached to a group message, resolved at read time (deleted files drop out). */
  attachments?: ChatMessageAttachment[];
  /** The earlier message of the same chat this one replies to; `deleted` when it is gone. */
  reply_to?: MessageReplyQuote;
  /** Set while the message is pinned to its chat; never on a deleted message. */
  pin?: MessagePin;
  /**
   * @deprecated The previous release's shape of `pin`, sent beside it for the rollout window
   * (name null once that person is gone). Remove after 450 ships.
   */
  pinned?: { at: string; by_id: string | null; by_name: string | null };
};
/** Who pinned a message and when; `by_name` reads "Former member" once the account is gone. */
export type MessagePin = { by_user_id: string | null; by_name: string; at: string };
/** A quoted original: author and a short plain excerpt, never its files or mentions. */
export type MessageReplyQuote = {
  id: string;
  author_name: string | null;
  excerpt: string;
  deleted: boolean;
  /** The original's last edit when this quote was read, so a client can tell which of two copies is newer. */
  edited_at: string | null;
};
/** A file attached to a people message: always read from `project_files`, never from stored metadata. */
export type ChatMessageAttachment = { id: string; name: string; mime_type: string | null; size_bytes: number | null };
export type Row = {
  id: string;
  kind: ChatKind;
  title: string;
  project: { id: string; short: string } | null;
  parent: { id: string; title: string } | null;
  peer?: { id: string; name: string; avatar_url: string | null };
  state: RunStatus | null;
  unread: boolean;
  /** Messages new to the reader in this chat (0 when read), counted up to 10: 10 means "10 or more". The Messages sidebar sums it per section. */
  unread_count: number;
  last_activity_at: string;
  preview: { author_name: string; text: string };
  task: { id: string; title: string; stage: string } | null;
  muted: boolean;
  /** The reader pinned this chat: it also shows in the sidebar's Pinned section. Personal, never shared. */
  pinned: boolean;
  /** A group's head count (the reader included) and its first members other than the reader, up to three. */
  member_count?: number;
  faces?: { id: string; name: string; avatar_url: string | null }[];
  /** The agents working in a group (the providers of its threads, first used first); empty until one is called in. */
  agents?: string[];
  /** The agent of an agent chat or thread, for its logo. */
  provider?: string;
};
export type ChatDetail = {
  notify: { level: "all" | "mentions" | "off"; is_default: boolean };
  id: string;
  kind: ChatKind;
  title: string;
  /** The team the conversation belongs to; a group's people and projects come from it. */
  team_id: string | null;
  /** The newest activity a reader can acknowledge (system lines never advance it). */
  last_activity_at: string;
  project: { id: string; name: string } | null;
  parent: { id: string; title: string } | null;
  root_message_id: string | null;
  dm_peer: { id: string; name: string; avatar_url: string | null; job_title: string | null } | null;
  faces: { id: string; name: string; avatar_url: string | null }[];
  member_count: number;
  my_role: "owner" | "member" | null;
  can_edit: boolean;
  can_run_agents: boolean;
  /** Group housekeeping any member does: rename, add people, connect a project when none is. */
  can_manage: boolean;
  /** Group owner or team owner/admin: remove other people, change or disconnect the project. */
  can_moderate: boolean;
  seen: { message_id: string; user_ids: string[] } | null;
};
export type MentionCandidate =
  | { kind: "person"; id: string; name: string; avatar_url: string | null }
  | { kind: "agent"; provider: string; model: string; allowed: boolean; reason?: string };
export type InboxRow = {
  /** "unread" is any other unread chat in the reader's scope, with no age limit. */
  type: "question" | "mention" | "assigned" | "dm" | "unread";
  chat: { id: string; kind: ChatKind; title: string; parent_title?: string; parent_id?: string };
  actor: PersonAuthor | AgentAuthor;
  count: number;
  sub: string;
  created_at: string;
  target_id: string;
  last_activity_at: string;
};
/** The needs-you badge by sidebar zone: agent chats, people's chats as a number, and plain unread people's chats. */
export type NeedsYouByZone = { tasks: number; messages: number; messages_dot: number };
export type WorkItem = {
  id: string;
  team_id: string;
  project_id: string;
  title: string;
  description: string | null;
  done_criteria: unknown[];
  stage: "todo" | "in_progress" | "needs_review" | "blocked" | "on_hold" | "done";
  assignee_kind: "person" | "agent" | "talent" | "match" | null;
  assignee_user_id: string | null;
  preferred_talent_id?: string | null;
  agent_provider: "claude" | "codex" | "opencode" | "cursor" | null;
  version: number;
  created_by: string | null;
  created_via: string;
  migrated_at: string | null;
  completed_at: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};
export type WorkItemChatLink = {
  id: string;
  work_item_id: string;
  chat_id: string;
  role: "primary" | "related";
  linked_via: string;
  linked_by: string | null;
  linked_at: string;
  unlinked_at: string | null;
  unlinked_by: string | null;
};
/** Invalidation hint: refetch on every event, even if last_activity_at is unchanged (edits/deletes). */
export type ChatActivityEvent = { chat_id: string; kind: ChatKind; parent_chat_id?: string; last_activity_at: string };
export type ChatMemberEvent = { chat_id: string; user_id: string; op: "add" | "remove" };
export type BadgesStaleEvent = Record<string, never>;
export type ThreadSummaryEvent = { task_id: string; parent_task_id?: string; rev: number };
export type WorkItemChangedEvent = { work_item_id: string; operation: "created" | "updated" | "deleted" };
