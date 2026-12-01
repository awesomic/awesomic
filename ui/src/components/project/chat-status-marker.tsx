import { cva } from "class-variance-authority";
import { Bot, LoaderCircle } from "lucide-react";
import type { AgentProvider } from "@/api/agent-session";
import { Avatar, AvatarFallback } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { type ChatMarkerLabels, resolveChatMarkerLabels } from "@/lib/chat-marker-label";
import { TaskPersonAvatar } from "../assigned-task/task-person-avatar";
import { ClaudeCodeIcon, CodexIcon, OpenCodeIcon } from "../icons";

/** The agent logo's size on every chat row, so the agent reads the same everywhere. */
const CHAT_PROVIDER_LOGO_CLASS = "size-4 shrink-0";

export function providerIcon(provider: AgentProvider | null | undefined, className = CHAT_PROVIDER_LOGO_CLASS) {
  switch (provider) {
    case "claude":
      return <ClaudeCodeIcon className={className} />;
    case "opencode":
      return <OpenCodeIcon className={className} />;
    case "cursor":
    case "codex":
      return <CodexIcon className={className} />;
    default:
      return null;
  }
}

export function providerName(provider: AgentProvider | null | undefined): string {
  switch (provider) {
    case "claude":
      return "Claude";
    case "opencode":
      return "OpenCode";
    case "cursor":
      return "Cursor";
    default:
      return "Codex";
  }
}

export function ChatRunningSpinner({ className }: { className?: string }) {
  return <LoaderCircle aria-hidden className={cn("!size-3 shrink-0 animate-spin text-foreground", className)} />;
}

/** Two-slot names for rows that render the icon and the status separately. */
function chatMarkerLabels(
  provider: AgentProvider | null | undefined,
  running: boolean,
  unread: boolean,
): ChatMarkerLabels {
  return resolveChatMarkerLabels({
    hasIcon: providerIcon(provider) !== null,
    providerLabel: providerName(provider),
    running,
    unread,
  });
}

/** Unread chats read heavier; read ones drop to normal weight, as in the Inbox. */
export const chatTitleVariants = cva("", {
  variants: {
    unread: {
      true: "font-semibold text-foreground",
      false: "font-normal",
    },
  },
  defaultVariants: { unread: false },
});

/** The unread mark. Only ever drawn in the state slot, never beside the spinner. */
export function ChatUnreadDot({ className }: { className?: string }) {
  return <span aria-hidden className={cn("size-2 shrink-0 rounded-full bg-primary", className)} />;
}

/**
 * Leading identity slot of a chat row: the agent's logo, always visible. The
 * slot is reserved even when the agent is unknown so titles stay in one column.
 */
export function ChatProviderLogo({
  provider,
  running,
  unread,
  className,
}: {
  provider: AgentProvider | null | undefined;
  running: boolean;
  unread: boolean;
  className?: string;
}) {
  const { iconLabel } = chatMarkerLabels(provider, running, unread);
  return (
    <span
      {...(iconLabel
        ? { "aria-label": iconLabel, role: "img", title: providerName(provider) }
        : { "aria-hidden": true })}
      className={cn("flex size-4 shrink-0 items-center justify-center", className)}
    >
      {providerIcon(provider)}
    </span>
  );
}

/**
 * An agent as a sidebar mark: its logo on a plain disc with a hairline edge, the size of a person's face
 * (`size-5`), so an agent chat, a person and a group's circles all stand at one height. A group's mark
 * uses it for the agents inside the group.
 */
export function ChatAgentMark({
  provider,
  className,
  labelled = true,
}: {
  provider: AgentProvider | null | undefined;
  className?: string;
  /** False when the row around it already names the agent (a group's mark says it once, for all its circles). */
  labelled?: boolean;
}) {
  const { iconLabel } = chatMarkerLabels(provider, false, false);
  return (
    <Avatar
      size="sm"
      {...(labelled && iconLabel
        ? { "aria-label": iconLabel, role: "img", title: providerName(provider) }
        : { "aria-hidden": true })}
      className={cn("size-5! shrink-0 rounded-full", className)}
    >
      <AvatarFallback className="rounded-full border border-border bg-background!">
        {providerIcon(provider, "size-3 shrink-0")}
      </AvatarFallback>
    </Avatar>
  );
}

/**
 * Leading slot of a compact (sidebar) chat row: the other person's face on a task a
 * person assigned, else the agent's logo.
 */
export function ChatRowLeadingMark({
  person,
  provider,
  running,
  unread,
  ringed = false,
}: {
  person: ChatLeadPerson | null;
  provider: AgentProvider | null | undefined;
  running: boolean;
  unread: boolean;
  /** Draws the agent as a ringed disc the size of a face (the sidebar rows) rather than the bare logo (tabs). */
  ringed?: boolean;
}) {
  if (!person) {
    if (!ringed) return <ChatProviderLogo provider={provider} running={running} unread={unread} />;
    // No agent known: an empty slot of the same size, so the title still lines up with the rows around it.
    return providerIcon(provider) ? (
      <ChatAgentMark provider={provider} />
    ) : (
      <span aria-hidden className="size-5 shrink-0" />
    );
  }
  const label = person.label ?? person.name ?? "A teammate";
  return (
    <TaskPersonAvatar
      person={person}
      size="sm"
      compact
      role="img"
      aria-label={label}
      title={label}
      {...(ringed ? { className: "size-5!" } : {})}
    />
  );
}

/**
 * Trailing state slot of a chat row: the spinner while the agent works, else
 * the unread dot, else nothing. The two share one slot, so a dot is never read
 * as a spinner frame, and the slot is always reserved so nothing shifts when a
 * chat starts, stops or is read.
 */
export function ChatStateMarker({
  provider,
  running,
  unread,
  className = "size-4",
  spinnerClassName,
}: {
  provider: AgentProvider | null | undefined;
  running: boolean;
  unread: boolean;
  /** Slot box; defaults to the logo's square. */
  className?: string;
  spinnerClassName?: string;
}) {
  const { statusLabel } = chatMarkerLabels(provider, running, unread);
  return (
    <span
      {...(statusLabel ? { "aria-label": statusLabel, role: "img", title: statusLabel } : { "aria-hidden": true })}
      className={cn("flex shrink-0 items-center justify-center", className)}
    >
      {running ? (
        <ChatRunningSpinner className={cn("!size-3.5", spinnerClassName)} />
      ) : unread ? (
        <ChatUnreadDot />
      ) : null}
    </span>
  );
}

/** The person who wrote a chat's latest message, when it was a person. */
export interface ChatLeadPerson {
  name: string | null;
  avatarUrl: string | null;
  /** Why this face leads, when it is not "wrote last" (e.g. "Assigned to Daria"). */
  label?: string;
}

/**
 * Whoever spoke last leads a chat row: a person's reply puts their face there,
 * anything else (the agent, or nobody yet) leaves it to the agent.
 */
export function chatLeadPerson(chat: {
  lastMessageRole?: string | null | undefined;
  lastMessageAuthorName?: string | null | undefined;
  lastMessageAuthorAvatarUrl?: string | null | undefined;
  /** Who to name when the message carries no author, e.g. the chat's creator. */
  fallbackName?: string | null | undefined;
}): ChatLeadPerson | null {
  if (chat.lastMessageRole !== "user") return null;
  return {
    name: chat.lastMessageAuthorName?.trim() || chat.fallbackName?.trim() || null,
    avatarUrl: chat.lastMessageAuthorAvatarUrl ?? null,
  };
}

/**
 * Leading avatar of a chat list row: the person who wrote last, else the agent's
 * logo on the muted disc. An agent not known yet still gets a neutral bot, so
 * the slot is never empty. Pair it with a `ChatStateMarker` given the same
 * `provider` (null when a person leads) so exactly one slot names the work.
 */
export function ChatLeadAvatar({
  provider,
  person,
  running,
  unread,
}: {
  provider: AgentProvider | null | undefined;
  person: ChatLeadPerson | null;
  running: boolean;
  unread: boolean;
}) {
  if (person) {
    const label = person.label ?? `${person.name ?? "A teammate"} wrote last`;
    return <TaskPersonAvatar person={person} size="lg" role="img" aria-label={label} title={label} />;
  }
  const label = chatMarkerLabels(provider, running, unread).iconLabel ?? "AI agent";
  return (
    <Avatar size="lg" role="img" aria-label={label} title={label}>
      <AvatarFallback>
        {providerIcon(provider, "size-6 shrink-0") ?? <Bot className="size-5 shrink-0" />}
      </AvatarFallback>
    </Avatar>
  );
}
