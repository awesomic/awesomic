import { ArrowLeft } from "lucide-react";
import type { ReactElement } from "react";
import { useNavigate } from "react-router-dom";
import type { Row } from "@/api/chat-v1-types";
import { ChatPersonAvatar } from "@/components/project/generation-byline";
import { usePeopleRecents } from "@/components/project/people-recents";
import { MessageComposer, type MessageComposerSource } from "@/components/prompt/composer-agent-chip/MessageComposer";
import { ChatComposerFooter } from "@/components/prompt/composer-mobile/ChatComposerFooter";
import { useRouteTabTitle } from "@/components/tabs/use-route-tab-title";
import { Button, Skeleton } from "@/components/ui";
import { cn } from "../ui/cn";

/**
 * The people chat page's root and header. The loaded chat and its loading frame share them, so the
 * header, its insets and the composer stay exactly in place when the chat arrives.
 */
export const CHAT_PAGE_MAIN_CLASS =
  "flex h-app-screen min-h-0 min-w-0 flex-1 flex-col bg-background pl-[var(--app-inset-left)] pr-[var(--app-inset-right)]";
export const CHAT_PAGE_HEADER_CLASS =
  "flex min-h-14 shrink-0 items-center gap-1 border-b px-1 pt-[var(--app-inset-top)] not-phone:gap-2 not-phone:px-4";

/** What the sidebar list already says about a chat before the chat's own request answers. */
export type KnownChat =
  | { kind: "dm"; name: string; avatarUrl: string | null }
  | { kind: "group"; title: string; memberCount: number | null };

/** A DM or a group from the sidebar list; null for anything else (threads, agent chats) or a chat not in it. */
export function knownChatFromRow(row: Row | undefined): KnownChat | null {
  if (row?.kind === "dm")
    return { kind: "dm", name: row.peer?.name || row.title, avatarUrl: row.peer?.avatarUrl ?? null };
  if (row?.kind === "group_chat") return { kind: "group", title: row.title, memberCount: row.memberCount ?? null };
  return null;
}

/** The heading the loaded chat shows for the same chat, so the tab and header do not change when it arrives. */
export function knownChatHeading(known: KnownChat): string {
  return known.kind === "dm" ? known.name : `# ${known.title}`;
}

// Placeholder rows in the people feed's rhythm: avatar column, name with time, one or two lines.
const FEED_ROWS = [
  { name: "w-28", lines: ["w-3/4"] },
  { name: "w-16", lines: ["w-2/3", "w-1/2"] },
  { name: "w-28", lines: ["w-5/6", "w-2/5"] },
  { name: "w-16", lines: ["w-1/2"] },
] as const;

function HeaderIdentity({ known }: { known: KnownChat | null }): ReactElement {
  if (!known)
    return (
      <div aria-hidden className="flex min-w-0 flex-1 items-center gap-1 not-phone:gap-2">
        <Skeleton className="size-8 shrink-0 rounded-full!" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-3 w-20" />
        </div>
      </div>
    );
  return (
    <>
      {known.kind === "dm" ? (
        <ChatPersonAvatar name={known.name} avatarUrl={known.avatarUrl} className="size-8! shrink-0" />
      ) : null}
      <div className="min-w-0 flex-1">
        <h1 className="truncate font-semibold">{knownChatHeading(known)}</h1>
        <p className="truncate text-xs text-muted-foreground">
          {known.kind === "dm" ? "Direct message" : known.memberCount ? `${known.memberCount} people` : "Group chat"}
        </p>
      </div>
    </>
  );
}

/**
 * The composer itself, disabled until the chat is known: the same box and buttons appear at once and
 * become live in place. Nothing can be typed or sent from it, so it needs no per-chat setup.
 */
function WaitingComposer({ chatId }: { chatId: string }): ReactElement {
  const source: MessageComposerSource = {
    key: `loading:${chatId}`,
    placeholder: "Write a message…",
    projectName: "",
    peopleOnly: true,
    candidates: async () => [],
    attachTarget: null,
    voiceProjectId: null,
    submit: async () => false,
  };
  return <MessageComposer source={source} disabled />;
}

/**
 * What a people chat shows while it loads: the real header (with Back, and the name and avatar the
 * sidebar already knows), placeholder messages in the feed's rhythm, and the composer, disabled.
 */
export function ChatLoadingFrame({ chatId, mobile }: { chatId: string; mobile: boolean }): ReactElement {
  const navigate = useNavigate();
  // The sidebar list already knows a DM's person or a group's name; the tab and header use it at once.
  const { rows } = usePeopleRecents();
  const known = knownChatFromRow(rows.find((row) => row.id === chatId));
  useRouteTabTitle(known && knownChatHeading(known));
  return (
    <main aria-busy="true" className={CHAT_PAGE_MAIN_CLASS}>
      <header className={CHAT_PAGE_HEADER_CLASS}>
        <Button
          variant="ghost"
          size="icon"
          className="min-h-11 min-w-11"
          aria-label="Back to Chats"
          onClick={() => navigate("/messages")}
        >
          <ArrowLeft />
        </Button>
        <HeaderIdentity known={known} />
        {/* Room for the loaded header's pin, notification and actions buttons, so a long name keeps its width. */}
        <div aria-hidden className="flex shrink-0">
          <span className="size-11" />
          <span className="size-11" />
          <span className="size-11" />
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-hidden">
        <div
          role="status"
          aria-label="Loading messages"
          className="mx-auto flex max-w-3xl flex-col gap-5 p-4 phone-wide:max-w-xl phone-landscape-wide:max-w-2xl"
        >
          {FEED_ROWS.map((row) => (
            <div key={`${row.name}-${row.lines.join("-")}`} aria-hidden className="flex gap-3">
              <Skeleton className="size-7 shrink-0 rounded-full!" />
              <div className="flex min-w-0 flex-1 flex-col gap-2 pt-1">
                <div className="flex items-center gap-2">
                  <Skeleton className={cn("h-3.5", row.name)} />
                  <Skeleton className="h-3 w-10" />
                </div>
                {row.lines.map((line) => (
                  <Skeleton key={line} className={cn("h-4", line)} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
      <ChatComposerFooter mobile={mobile} showPreviewNotice={false}>
        <WaitingComposer chatId={chatId} />
      </ChatComposerFooter>
    </main>
  );
}
