import type { ReactElement } from "react";
import type { AgentEventPayload } from "../../api/agent-session";
import { AGENT_PROVIDER_LOGOS } from "../../lib/agent-provider-logos";
import { displayEmail } from "../../lib/display-email";
import { isDetachedAuthor } from "../../lib/message-author";
import { assistantAvatarModel } from "../../lib/runtime-model-label";
import { Avatar, AvatarFallback, AvatarImage } from "../ui";
import { ChatMessageIdentity } from "./chat-message-parts";

export interface ChatMessageUser {
  id: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export function MessageAvatar({
  kind,
  model,
  user,
  currentUser,
}: {
  kind: "user" | "assistant";
  model?: string;
  user?: ChatMessageUser | null;
  currentUser?: ChatMessageUser | null;
}): ReactElement {
  if (kind === "assistant") {
    const selectedModel = assistantAvatarModel(model);
    // No provider means nothing here knows who ran the turn. Drawing a mark
    // anyway would be a stronger claim than the label, and a wrong one.
    const logo = selectedModel.provider ? AGENT_PROVIDER_LOGOS[selectedModel.provider] : null;
    return (
      <Avatar
        size="sm"
        className="border border-border bg-background"
        aria-label={`${selectedModel.label} assistant avatar`}
        title={selectedModel.label}
      >
        {logo ? (
          <img src={logo} alt="" className="size-full p-1 object-contain" />
        ) : (
          <AvatarFallback aria-hidden>?</AvatarFallback>
        )}
      </Avatar>
    );
  }

  const label = user?.name?.trim() || displayEmail(user?.email) || "You";
  const initials = initialsFor(label);
  const isCurrentUser = isSameUser(user ?? null, currentUser ?? null);
  return (
    <Avatar
      size="sm"
      className="border border-border bg-muted"
      aria-label={isCurrentUser ? "Your avatar" : `${label} avatar`}
      title={label}
    >
      {user?.avatarUrl ? <AvatarImage src={user.avatarUrl} alt="" /> : null}
      <AvatarFallback>{initials}</AvatarFallback>
    </Avatar>
  );
}

export function userForMessage(
  payload: Extract<AgentEventPayload, { type: "message" }>,
  currentUser: ChatMessageUser | null | undefined,
): ChatMessageUser | null {
  if (isDetachedAuthor(payload.author)) return null;
  return payload.author ?? currentUser ?? null;
}

export function labelForUserMessage(
  user: ChatMessageUser | null,
  currentUser: ChatMessageUser | null | undefined,
): string {
  if (isSameUser(user, currentUser ?? null)) return "You";
  return user?.name?.trim() || displayEmail(user?.email) || "User";
}

export function isSameUser(a: ChatMessageUser | null, b: ChatMessageUser | null): boolean {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  return a.email.trim().toLowerCase() !== "" && a.email.trim().toLowerCase() === b.email.trim().toLowerCase();
}

function initialsFor(value: string): string {
  const words = value
    .replace(/@.*$/, "")
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (words.length === 0) return "Y";
  return words
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? "")
    .join("");
}

export function AssistantMessageIdentity({ model, createdAt }: { model: string; createdAt: string }): ReactElement {
  const assistantModel = assistantAvatarModel(model);
  return (
    <ChatMessageIdentity
      side="start"
      avatar={<MessageAvatar kind="assistant" model={model} />}
      label={assistantModel.label}
      createdAt={createdAt}
    />
  );
}
