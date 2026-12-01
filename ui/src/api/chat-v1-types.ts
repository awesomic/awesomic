/** CamelCase UI mirror of the frozen Chat v1 wire contracts. */
export type ChatKind = "agent" | "group_chat" | "dm" | "thread";
export type NotifyLevel = "all" | "mentions" | "off";
export type RunStatus = "working" | "needs_input" | "done" | "failed";
/** Machine-readable error-envelope cause; the database validates its slug format. */
export type RunCause = string | null;
export type PersonAuthor = { kind: "person"; id: string; name: string; avatarUrl: string | null };
export type AgentAuthor = { kind: "agent"; provider: string; model: string };
export type SystemEvent = {
  event: "created" | "joined" | "left" | "tracked" | "project_connected" | "project_disconnected";
  userIds: string[];
  invitedBy?: string;
  by?: string;
  /** Set on project_connected: the project the group's agents now work in. */
  projectId?: string;
  projectName?: string;
};
export type RunSummary = {
  taskId: string;
  status: RunStatus;
  cause: RunCause;
  steps: number;
  agent: { provider: string; model: string };
  pendingQuestions: number;
  turnAuthorId: string | null;
  forYou: boolean;
  startedAt: string;
  settledAt: string | null;
  rev: number;
};
export type Msg = {
  id: string;
  chatId: string;
  source: "person" | "agent" | "system";
  author: PersonAuthor | AgentAuthor | null;
  body: string;
  mentions: { userId: string; name: string }[];
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  system?: SystemEvent;
  thread?: { id: string; run: RunSummary | null };
  /** Project files attached to a group message, resolved by the server at read time. */
  attachments?: ChatMessageAttachment[];
  /** The earlier message of the same chat this one replies to; `deleted` when it is gone. */
  replyTo?: MessageReplyQuote;
  /** Set while the message is pinned to its chat. */
  pin?: MessagePin;
  /**
   * @deprecated The previous release's shape of `pin`, still sent for the rollout window
   * (name null once that person is gone). Read either through `pinOf`; remove after 450 ships.
   */
  pinned?: { at: string; byId: string | null; byName: string | null };
};
export type MessagePin = { byUserId: string | null; byName: string; at: string };
export type MessageReplyQuote = {
  id: string;
  authorName: string | null;
  excerpt: string;
  deleted: boolean;
  /** The original's last edit when this quote was read, so a client can tell which of two copies is newer. */
  editedAt: string | null;
};
export type ChatMessageAttachment = { id: string; name: string; mimeType: string | null; sizeBytes: number | null };
export type Row = {
  id: string;
  kind: ChatKind;
  title: string;
  project: { id: string; short: string } | null;
  parent: { id: string; title: string } | null;
  peer?: { id: string; name: string; avatarUrl: string | null };
  state: RunStatus | null;
  unread: boolean;
  /** Messages new to the reader in this chat; 0 when read. */
  unreadCount: number;
  lastActivityAt: string;
  preview: { authorName: string; text: string };
  task: { id: string; title: string; stage: string } | null;
  muted: boolean;
  /** The reader pinned this chat: it also shows in the sidebar's Pinned section. Personal, never shared. */
  pinned: boolean;
  /** A group's head count (the reader included) and its first members other than the reader, up to three. */
  memberCount?: number;
  faces?: { id: string; name: string; avatarUrl: string | null }[];
  /** The agents working in a group (the providers of its threads, first used first); empty until one is called in. */
  agents?: string[];
  /** The agent of an agent chat or thread, for its logo. */
  provider?: string;
};
export type ChatDetail = {
  notify: { level: "all" | "mentions" | "off"; isDefault: boolean };
  id: string;
  kind: ChatKind;
  title: string;
  /** The team the conversation belongs to; a group's people and projects come from it. */
  teamId: string | null;
  /** The newest activity a reader can acknowledge (system lines never advance it). */
  lastActivityAt: string;
  project: { id: string; name: string } | null;
  parent: { id: string; title: string } | null;
  rootMessageId: string | null;
  dmPeer: { id: string; name: string; avatarUrl: string | null; jobTitle: string | null } | null;
  faces: { id: string; name: string; avatarUrl: string | null }[];
  memberCount: number;
  myRole: "owner" | "member" | null;
  canEdit: boolean;
  canRunAgents: boolean;
  /** Group housekeeping any member does: rename, add people, connect a project when none is. */
  canManage: boolean;
  /** Group owner or team owner/admin: remove other people, change or disconnect the project. */
  canModerate: boolean;
  seen: { messageId: string; userIds: string[] } | null;
};
export type MentionCandidate =
  | { kind: "person"; id: string; name: string; avatarUrl: string | null }
  | { kind: "agent"; provider: string; model: string; allowed: boolean; reason?: string };
export type InboxRow = {
  type: "question" | "mention" | "assigned" | "dm" | "unread";
  chat: { id: string; kind: ChatKind; title: string; parentTitle?: string; parentId?: string };
  actor: PersonAuthor | AgentAuthor;
  count: number;
  sub: string;
  createdAt: string;
  targetId: string;
  lastActivityAt: string;
};
/** The needs-you badge by sidebar zone: agent chats, people's chats as a number, and plain unread people's chats. */
export type NeedsYouByZone = { tasks: number; messages: number; messagesDot: number };
export type WorkItem = {
  id: string;
  teamId: string;
  projectId: string;
  title: string;
  description: string | null;
  doneCriteria: unknown[];
  stage: "todo" | "in_progress" | "needs_review" | "blocked" | "on_hold" | "done";
  assigneeKind: "person" | "agent" | "talent" | "match" | null;
  assigneeUserId: string | null;
  preferredTalentId?: string | null;
  agentProvider: "claude" | "codex" | "opencode" | "cursor" | null;
  version: number;
  createdBy: string | null;
  createdVia: string;
  migratedAt: string | null;
  completedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
export type WorkItemChatLink = {
  id: string;
  workItemId: string;
  chatId: string;
  role: "primary" | "related";
  linkedVia: string;
  linkedBy: string | null;
  linkedAt: string;
  unlinkedAt: string | null;
  unlinkedBy: string | null;
};
export type ChatActivityEvent = { chatId: string; kind: ChatKind; parentChatId?: string; lastActivityAt: string };
export type ChatMemberEvent = { chatId: string; userId: string; op: "add" | "remove" };
export type BadgesStaleEvent = Record<string, never>;
export type ThreadSummaryEvent = { taskId: string; parentTaskId?: string; rev: number };
export type WorkItemChangedEvent = { workItemId: string; operation: "created" | "updated" | "deleted" };
