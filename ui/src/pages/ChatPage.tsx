import { ArrowLeft, ListTodo, MoreHorizontal, Pencil } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router-dom";
import { toast } from "sonner";
import type { ChatDetail, Msg } from "@/api/chat-v1-types";
import { deleteChatMessage, editChatMessage, getChat, getChatMessages } from "@/api/chats";
import { PeopleConversationPanel } from "@/components/chat/ChatConversationPanel";
import { ChatMessageList } from "@/components/chat/message/ChatMessageList";
import { ChatNotifyMenu } from "@/components/chat-notify/ChatNotifyMenu";
import { useChatPresence } from "@/components/chat-notify/use-chat-presence";
import { ChatEmptyStart } from "@/components/chats/ChatEmptyStart";
import { CHAT_PAGE_HEADER_CLASS, CHAT_PAGE_MAIN_CLASS, ChatLoadingFrame } from "@/components/chats/ChatLoadingFrame";
import { ChatMembers } from "@/components/chats/ChatMembers";
import { ConnectProjectDialog } from "@/components/chats/ConnectProjectDialog";
import { GroupProjectChip } from "@/components/chats/GroupProjectChip";
import type { NewGroupLocationState } from "@/components/chats/NewChatDialogs";
import { overlayPins } from "@/components/chats/pin-state";
import { PinnedHeaderButton } from "@/components/chats/pinned-messages";
import { RenameGroupDialog } from "@/components/chats/RenameGroupDialog";
import { SeenLine } from "@/components/chats/SeenLine";
import { mergeSystemLines } from "@/components/chats/system-lines";
import { useChatEvents } from "@/components/chats/use-chat-events";
import { useChatPins } from "@/components/chats/use-chat-pins";
import { reconcileReplyQuotes, useChatReply } from "@/components/chats/use-chat-reply";
import { useGroupProjectPicker } from "@/components/chats/use-group-project-picker";
import { ChatPersonAvatar } from "@/components/project/generation-byline";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { ChatComposer } from "@/components/prompt/composer-agent-chip/ChatComposer";
import { ChatComposerFooter } from "@/components/prompt/composer-mobile/ChatComposerFooter";
import { useChatTarget } from "@/components/recents/use-chat-target";
import { RunCard } from "@/components/run-card/RunCard";
import { useRouteTabTitle } from "@/components/tabs/use-route-tab-title";
import { ChatMenuDropdownItem, createChatMenuChoice } from "@/components/task/chat-menu";
import { TrackTaskDialog, useTrackTask } from "@/components/task-header/TrackTaskAction";
import { useTaskMenuItems } from "@/components/task-header/use-task-menu-items";
import { ThreadView } from "@/components/thread/ThreadView";
import { usePageThreadEvents } from "@/components/thread/use-page-thread-events";
import { useThreadParam } from "@/components/thread/use-thread-param";
import {
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Input,
} from "@/components/ui";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { useAuthStore } from "@/stores/auth-store";
import { useInboxReadStore } from "@/stores/inbox-read-store";

export function ChatPage({
  headerMenuItems,
  resolvedChatId,
}: {
  headerMenuItems?: ReactNode;
  resolvedChatId?: string;
}) {
  const { chatId: routeChatId } = useParams();
  const chatId = resolvedChatId ?? routeChatId;
  const navigate = useNavigate();
  // A group just made with an agent opens with that agent picked in the composer, once: the
  // router state is cleared, so a reload or Back never picks the agent again.
  const location = useLocation();
  const [opened, setOpened] = useState<{ chatId: string; agent: NonNullable<NewGroupLocationState["agent"]> } | null>(
    null,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: each navigation (location.key) is read once.
  useEffect(() => {
    const agent = (location.state as NewGroupLocationState | null)?.agent;
    if (!agent || !chatId) return;
    setOpened({ chatId, agent });
    navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
  }, [location.key]);
  // Leaving the chat drops the pick, so coming back (Back, the sidebar) never picks it again.
  useEffect(() => {
    setOpened((current) => (current && current.chatId !== chatId ? null : current));
  }, [chatId]);
  const openedWith = opened && opened.chatId === chatId ? opened.agent : undefined;
  const mobileViewport = useMobileViewport();
  const { threadId, openThread, closeThread } = useThreadParam(chatId ?? "");
  const access = useAuthStore((s) => s.accessGeneration);
  const [loadedAccess, setLoadedAccess] = useState<number | null>(null);
  const user = useAuthStore((s) => s.user),
    enabled = isChatV1Enabled(user);
  const [chat, setChat] = useState<ChatDetail | null>(null),
    [messages, setMessages] = useState<Msg[]>([]),
    [cursor, setCursor] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null),
    [members, setMembers] = useState(false),
    [renaming, setRenaming] = useState(false),
    [loading, setLoading] = useState(false);
  const projectPicker = useGroupProjectPicker(chatId);
  const trackTask = useTrackTask(
    chatId ?? "",
    chat?.project?.id ?? null,
    chat?.kind === "dm" && chat.dmPeer ? `Chat with ${chat.dmPeer.name}` : chat?.title,
  );
  // The task's status and Untrack are rows of the More menu on every screen; the header has no chip.
  const taskMenu = useTaskMenuItems(chatId ?? "");
  // "Assign to" opens its list once the menu has closed and let go of focus.
  const [{ choose: chooseMenuItem, handleCloseAutoFocus: menuCloseAutoFocus }] = useState(createChatMenuChoice);
  // A tracked chat keeps its own name in the tab; the task shows as the header chip.
  useRouteTabTitle(
    threadId || chat?.kind === "thread"
      ? null
      : chat?.kind === "dm"
        ? chat.dmPeer?.name
        : chat
          ? `# ${chat.title}`
          : null,
  );
  useChatPresence(chat && chat.id === chatId && loadedAccess === access && !threadId ? chat.id : null);
  const [greeting, setGreeting] = useState<{ chatId: string; n: number } | null>(null);
  const [editing, setEditing] = useState<Msg | null>(null),
    [editText, setEditText] = useState("");
  const paged = useRef(false);
  const activeId = useRef(chatId);
  activeId.current = chatId;
  const identity = `${user?.id ?? ""}:${access}:${chatId ?? ""}:${enabled}`;
  const activeIdentity = useRef(identity);
  activeIdentity.current = identity;
  const generation = useRef(0),
    tail = useRef<HTMLDivElement>(null),
    pane = useRef<HTMLDivElement>(null);
  const reply = useChatReply(chatId, messages, pane);
  // A failed pin puts the old state back; the conversation itself stays usable.
  const pinsError = useCallback(() => toast.error("Could not update the pin"), []);
  const pinViewer = useMemo(() => (user ? { id: user.id, name: user.name } : null), [user]);
  const pins = useChatPins(chatId, pinViewer, pinsError);
  const reloadPins = pins.reload;
  const shownMessages = useMemo(() => overlayPins(messages, pins.view), [messages, pins.view]);
  const refresh = useCallback(async () => {
    if (!chatId) return;
    const ticket = ++generation.current;
    // A refresh supersedes any older pagination request and releases its loading state.
    setLoading(false);
    try {
      const [detail, page] = await Promise.all([getChat(chatId), getChatMessages(chatId), reloadPins()]);
      if (ticket !== generation.current) return;
      setLoadedAccess(access);
      setChat(detail.chat);
      setMessages((old) =>
        [...old.filter((m) => !page.messages.some((n) => n.id === m.id)), ...page.messages].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt),
        ),
      );
      if (!paged.current) setCursor(page.nextCursor);
      setError(null);
    } catch {
      if (ticket === generation.current) {
        setChat(null);
        setError("You no longer have access to this chat, or it could not be loaded.");
      }
    }
  }, [chatId, access, reloadPins]);
  useEffect(() => {
    setChat(null);
    setMessages([]);
    setCursor(null);
    setGreeting(null);
    setLoading(false);
    paged.current = false;
    if (enabled) void refresh();
    return () => {
      generation.current++;
    };
  }, [enabled, refresh]);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatConnected = useChatEvents(enabled, (event) => {
    if (event.type !== "reconnected" && event.payload.chatId !== chatId) return;
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => void refresh(), 300);
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: cancel pending hints when the conversation refresh identity changes.
  useEffect(
    () => () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    },
    [refresh],
  );
  useEffect(() => {
    if (!enabled || chatConnected) return;
    const poll = setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 30000);
    return () => clearInterval(poll);
  }, [enabled, chatConnected, refresh]);
  // Scroll the message pane only: `scrollIntoView` also scrolls the shell around the page,
  // which pushed the composer under the window's bottom edge after a send.
  const scrollPaneToEnd = useCallback(() => {
    if (pane.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, []);
  const firstPositioned = useRef<string | null>(null);
  useEffect(() => {
    if (messages.length && firstPositioned.current !== chatId) {
      firstPositioned.current = chatId ?? null;
      scrollPaneToEnd();
    }
  }, [messages.length, chatId, scrollPaneToEnd]);

  useChatTarget(
    messages,
    () => {
      if (!cursor || loading || !chatId) return;
      setLoading(true);
      const id = chatId;
      const ticket = generation.current;
      const current = () =>
        activeId.current === id && activeIdentity.current === identity && generation.current === ticket;
      void getChatMessages(id, cursor)
        .then((page) => {
          if (!current()) return;
          paged.current = true;
          setMessages((old) => [...page.messages, ...old.filter((m) => !page.messages.some((n) => n.id === m.id))]);
          setCursor(page.nextCursor);
        })
        .catch(() => {
          if (current()) setError("Could not load the linked message");
        })
        .finally(() => {
          if (current()) setLoading(false);
        });
    },
    !!cursor,
  );

  const latest = messages.at(-1);
  const latestRef = useRef(latest);
  latestRef.current = latest;
  // The chat's own activity cursor: system lines (joins, a connected project) never advance it,
  // so a receipt stamped with it is always accepted and clears the unread state.
  const activityAtRef = useRef<string | undefined>(undefined);
  activityAtRef.current = chat?.lastActivityAt;
  const lastActivityAt = chat?.lastActivityAt;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new message or a newer activity cursor (a rename, a connected project) restarts the read acknowledgement while the tail stays in view.
  useEffect(() => {
    if (!latestRef.current || !chatId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (timer) clearTimeout(timer);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        cancel();
        if (entries[0]?.isIntersecting && document.hasFocus() && document.visibilityState === "visible")
          timer = setTimeout(() => {
            if (activityAtRef.current && document.hasFocus() && document.visibilityState === "visible")
              void useInboxReadStore
                .getState()
                .markReadEverywhere(chatId, activityAtRef.current)
                .catch(() => {});
          }, 1000);
      },
      { root: pane.current, threshold: 1 },
    );
    if (tail.current) observer.observe(tail.current);
    const restart = () => {
      cancel();
      if (tail.current) {
        observer.unobserve(tail.current);
        observer.observe(tail.current);
      }
    };
    window.addEventListener("focus", restart);
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", restart);
    return () => {
      cancel();
      observer.disconnect();
      window.removeEventListener("focus", restart);
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", restart);
    };
  }, [chatId, latest?.id, lastActivityAt]);
  const threadEvents = usePageThreadEvents(
    enabled ? chat?.project?.id : undefined,
    messages.flatMap((message) => (message.thread?.run ? [message.thread.run] : [])),
    threadId ?? (chat?.kind === "thread" ? chat.id : null),
    () => {
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
      refreshTimer.current = setTimeout(() => void refresh(), 300);
    },
  );
  if (!enabled) return <Navigate to="/recents" replace />;
  if (threadId)
    return (
      <ThreadView
        key={threadId}
        threadId={threadId}
        expectedParentId={chatId}
        signal={threadEvents.signal}
        connected={threadEvents.connected}
        streamProjectId={chat?.project?.id}
        onBack={closeThread}
      />
    );
  if (chat?.kind === "thread")
    return (
      <ThreadView
        key={chat.id}
        threadId={chat.id}
        signal={threadEvents.signal}
        connected={threadEvents.connected}
        streamProjectId={chat.project?.id}
        onBack={() => navigate(chat.parent?.id ? `/chats/${chat.parent.id}` : "/messages", { replace: true })}
      />
    );
  if (error)
    return (
      <main className="p-6">
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Chat unavailable</EmptyTitle>
            <EmptyDescription role="alert">{error}</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild variant="outline">
              <Link to="/messages">Back to Chats</Link>
            </Button>
            <Button onClick={() => void refresh()}>Retry</Button>
          </EmptyContent>
        </Empty>
      </main>
    );
  if (!chat) return <ChatLoadingFrame chatId={chatId ?? ""} mobile={mobileViewport} />;
  const ownLatest = [...messages].reverse().find((m) => m.author?.kind === "person" && m.author.id === user?.id);
  const loadOlder = async () => {
    if (!cursor || loading || !chatId) return;
    const id = chatId;
    const ticket = generation.current;
    const current = () =>
      activeId.current === id && activeIdentity.current === identity && generation.current === ticket;
    setLoading(true);
    try {
      const page = await getChatMessages(id, cursor);
      if (!current()) return;
      paged.current = true;
      setMessages((old) => [...page.messages.filter((m) => !old.some((n) => n.id === m.id)), ...old]);
      setCursor(page.nextCursor);
    } catch {
      if (current()) setError("Could not load older messages");
    } finally {
      if (current()) setLoading(false);
    }
  };
  return (
    // The side insets sit on the root, as on the agent chat page: a phone held
    // sideways puts the Dynamic Island over one edge, and the back button, the
    // header actions and the composer's send button all live on those edges.
    // Both insets are 0 upright, on iPad and on desktop.
    <main className={CHAT_PAGE_MAIN_CLASS}>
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
        {chat.kind === "dm" && chat.dmPeer ? (
          <ChatPersonAvatar name={chat.dmPeer.name} avatarUrl={chat.dmPeer.avatarUrl} className="size-8! shrink-0" />
        ) : null}
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-semibold">{chat.kind === "dm" ? chat.dmPeer?.name : `# ${chat.title}`}</h1>
          <p className="truncate text-xs text-muted-foreground">
            {chat.kind === "dm" ? (chat.dmPeer?.jobTitle ?? "Direct message") : `${chat.memberCount} people`}
          </p>
        </div>
        <GroupProjectChip chat={chat} compact={mobileViewport} onConnect={projectPicker.manage} />
        {chat.kind === "group_chat" && (
          <Button
            variant="ghost"
            className="min-h-11 shrink-0 gap-1.5 px-2"
            aria-label={`Members, ${chat.memberCount}`}
            onClick={() => setMembers(true)}
          >
            <span className="flex -space-x-1.5">
              {chat.faces.slice(0, mobileViewport ? 2 : 3).map((p) => (
                <ChatPersonAvatar
                  key={p.id}
                  name={p.name}
                  avatarUrl={p.avatarUrl}
                  className="size-6 ring-2 ring-background"
                />
              ))}
            </span>
            <span className="phone:hidden">Members</span>
          </Button>
        )}
        <PinnedHeaderButton
          pins={pins.pins}
          complete={pins.view.complete}
          failed={pins.failed}
          onOpen={reply.openMessage}
          onUnpin={(m) => void pins.toggle(m)}
          onRetry={() => void reloadPins()}
        />
        <span className="shrink-0">
          <ChatNotifyMenu chatId={chat.id} kind={chat.kind} />
        </span>
        {(headerMenuItems ||
          trackTask.available ||
          taskMenu.items.length > 0 ||
          (chat.kind === "group_chat" && chat.canManage)) && (
          // The assignee list (a row of the menu) hangs from the button, so the two share one frame.
          <span className="relative flex shrink-0">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="min-h-11 min-w-11 shrink-0" aria-label="Chat actions">
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              {/* Wide enough for "Rename group" and a status row with its chevron on one line. */}
              <DropdownMenuContent align="end" className="min-w-64!" onCloseAutoFocus={menuCloseAutoFocus}>
                {chat.kind === "group_chat" && chat.canManage && (
                  <DropdownMenuItem onSelect={() => setRenaming(true)}>
                    <Pencil />
                    <span className="whitespace-nowrap">Rename group</span>
                  </DropdownMenuItem>
                )}
                {trackTask.available && (
                  <DropdownMenuItem disabled={trackTask.busy} onSelect={trackTask.track}>
                    <ListTodo />
                    <span className="whitespace-nowrap">Track as task</span>
                  </DropdownMenuItem>
                )}
                {taskMenu.items.map((item) => (
                  <ChatMenuDropdownItem key={item.key} item={item} onChoose={chooseMenuItem} />
                ))}
                {headerMenuItems}
              </DropdownMenuContent>
            </DropdownMenu>
            {taskMenu.dialog}
          </span>
        )}
      </header>
      <PeopleConversationPanel ref={pane} aria-label="Chat conversation" className="min-h-0 flex-1 overflow-y-auto">
        {/* Same column as the composer below on a wide phone. */}
        <div className="mx-auto max-w-3xl space-y-4 p-4 phone-wide:max-w-xl phone-landscape-wide:max-w-2xl">
          {cursor && (
            <Button variant="ghost" disabled={loading} onClick={() => void loadOlder()}>
              Load older messages
            </Button>
          )}
          {chat.kind === "dm" && chat.dmPeer && messages.length === 0 && !cursor ? (
            <ChatEmptyStart
              name={chat.dmPeer.name}
              avatarUrl={chat.dmPeer.avatarUrl}
              jobTitle={chat.dmPeer.jobTitle}
              onSayHi={() => setGreeting({ chatId: chat.id, n: (greeting?.n ?? 0) + 1 })}
              onTrack={trackTask.available && !trackTask.busy ? trackTask.track : undefined}
            />
          ) : null}
          <ChatMessageList
            runSlot={(message) =>
              message.thread?.run ? (
                <RunCard
                  run={threadEvents.summaries[message.thread.id] ?? message.thread.run}
                  projectId={chat.project?.id}
                  onOpen={() => {
                    if (message.thread) openThread(message.thread.id);
                  }}
                />
              ) : null
            }
            items={mergeSystemLines(reconcileReplyQuotes(shownMessages)).map((message) => ({
              origin: "chat" as const,
              message,
            }))}
            viewerId={user?.id ?? null}
            chatId={chat.id}
            dmPeerId={chat.kind === "dm" ? (chat.dmPeer?.id ?? null) : null}
            groupOwner={chat.myRole === "owner"}
            onReply={reply.startReply}
            onTogglePin={(m) => void pins.toggle(m)}
            onOpenMessage={reply.openMessage}
            highlightedId={reply.highlightedId}
            onEdit={(message) => {
              setEditing(message);
              setEditText(message.body);
            }}
            onDelete={(m) => {
              void deleteChatMessage(chat.id, m.id)
                .then(refresh)
                .catch(() => setError("Could not delete message"));
            }}
          />
          <SeenLine chat={chat} messageId={ownLatest?.id} />
          <div ref={tail} className="h-1" />
        </div>
      </PeopleConversationPanel>
      <ChatComposerFooter mobile={mobileViewport} showPreviewNotice={false}>
        <ChatComposer
          prefill={greeting?.chatId === chat.id ? { id: greeting.n, text: "Hi 👋" } : undefined}
          initialAgent={openedWith}
          chat={chat}
          replyTo={reply.replyTo}
          replyFocus={reply.replyFocus}
          onCancelReply={reply.cancelReply}
          onSent={() => {
            setGreeting(null);
            reply.cancelReply();
            void refresh();
            requestAnimationFrame(scrollPaneToEnd);
          }}
          onOpenThread={openThread}
          onProjectRequired={projectPicker.request}
        />
      </ChatComposerFooter>
      <Dialog
        open={editing !== null}
        onOpenChange={(open) => {
          if (!open) setEditing(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit message</DialogTitle>
          </DialogHeader>
          <Input aria-label="Message" value={editText} onChange={(e) => setEditText(e.target.value)} />
          <Button
            disabled={!editText.trim()}
            onClick={() => {
              if (editing)
                void editChatMessage(chat.id, editing.id, editText)
                  .then(() => {
                    setEditing(null);
                    void refresh();
                  })
                  .catch(() => setError("Could not edit message"));
            }}
          >
            Save
          </Button>
        </DialogContent>
      </Dialog>
      <TrackTaskDialog track={trackTask} projectId={chat.project?.id ?? null} />
      <ConnectProjectDialog
        chat={chat}
        open={projectPicker.open}
        reason={projectPicker.reason}
        onOpenChange={(open) => {
          if (!open) projectPicker.close(null);
        }}
        onConnected={(connected) => {
          // A connect that finishes after the viewer left this chat must not paint it over the new one.
          if (connected.id !== activeId.current) return;
          setChat(connected);
          projectPicker.close(connected);
          void refresh();
        }}
      />
      <RenameGroupDialog
        chatId={chat.id}
        title={chat.title}
        open={renaming}
        onOpenChange={setRenaming}
        onRenamed={() => void refresh()}
      />
      <ChatMembers
        chat={chat}
        open={members}
        onOpenChange={setMembers}
        refresh={() => void refresh()}
        onLeave={() => navigate("/messages")}
      />
    </main>
  );
}
