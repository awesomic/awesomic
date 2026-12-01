import { ArrowLeft, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useChatTarget } from "@/components/recents/use-chat-target";

import {
  type ChatQuestion,
  getRunSummary,
  getThreadQuestions,
  getThreadTimeline,
  type ThreadTimelineMessage,
} from "../../api/chat-agent";
import type { ChatDetail, Msg, RunSummary } from "../../api/chat-v1-types";
import { getChat } from "../../api/chats";
import { useAuthStore } from "../../stores/auth-store";
import { ChatMessage } from "../chat/message/ChatMessage";
import { QuestionCard } from "../chat/QuestionCard";
import { useChatPresence } from "../chat-notify/use-chat-presence";
import { useChatEvents } from "../chats/use-chat-events";
import { useMobileViewport } from "../project/recents-mobile/use-mobile-viewport";
import { ChatComposer } from "../prompt/composer-agent-chip/ChatComposer";
import {
  MOBILE_NAV_COMPOSER_RESERVE_CLASS,
  PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS,
  useMobileComposerKeyboardState,
} from "../prompt/composer-mobile/use-mobile-composer-dock";
import { useRouteTabTitle } from "../tabs/use-route-tab-title";
import { Button } from "../ui";
import { cn } from "../ui/cn";
import { ThreadAgentContent } from "./ThreadAgentContent";
import { mergeThreadItems, threadAgentName, threadParentRedirect, visibleThreadItems } from "./thread-page-model";
import type { ThreadSignal } from "./use-page-thread-events";
export function ThreadView({
  threadId,
  onBack,
  expectedParentId,
  signal,
  connected = false,
  streamProjectId,
}: {
  threadId: string;
  onBack?: () => void;
  expectedParentId?: string | undefined;
  signal?: ThreadSignal | null;
  connected?: boolean;
  /** The project whose event stream `connected` describes. */
  streamProjectId?: string | undefined;
}) {
  const streamConnected = useRef(false);
  const navigate = useNavigate();
  const mobileViewport = useMobileViewport();
  const keyboardOpen = useMobileComposerKeyboardState(mobileViewport);
  const paged = useRef(false);
  const activeThread = useRef(threadId);
  activeThread.current = threadId;

  const requestId = useRef(0);
  const viewerId = useAuthStore((s) => s.user?.id ?? null);
  const [run, setRun] = useState<RunSummary | null>(null);
  const [chat, setChat] = useState<ChatDetail | null>(null);
  // A thread keeps the project its run started in; after its group connects another project the
  // page streams the new one, so this thread polls instead of trusting that stream.
  const live = connected && !!chat?.project && chat.project.id === streamProjectId;
  streamConnected.current = live;
  useChatPresence(chat?.id === threadId ? chat.id : null);
  useRouteTabTitle(chat ? `Thread · ${chat.parent?.title ?? chat.title}` : null);
  const [root, setRoot] = useState<Msg | null>(null);
  const [items, setItems] = useState<ThreadTimelineMessage[]>([]);
  const [questions, setQuestions] = useState<ChatQuestion[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    const ticket = ++requestId.current;
    try {
      const [detail, timeline, qs, summary] = await Promise.all([
        getChat(threadId),
        getThreadTimeline(threadId),
        getThreadQuestions(threadId),
        getRunSummary(threadId).catch(() => null),
      ]);
      if (ticket !== requestId.current) return;
      const redirect = threadParentRedirect(expectedParentId, detail.chat.parent?.id, threadId);
      if (redirect) {
        navigate(redirect, { replace: true });
        return;
      }
      setRun(summary);
      setChat(detail.chat);
      setRoot(timeline.root);
      setItems((current) => mergeThreadItems(current, timeline.items));
      if (!paged.current) setCursor(timeline.nextCursor);
      setQuestions(qs);
      setError(null);
    } catch (e) {
      if (ticket === requestId.current) {
        setRun(null);
        setChat(null);
        setRoot(null);
        setItems([]);
        setQuestions([]);
        setError(e instanceof Error ? e.message : "Could not load thread");
      }
    } finally {
      if (ticket === requestId.current) setLoading(false);
    }
  }, [threadId, expectedParentId, navigate]);
  useEffect(() => {
    setLoading(true);
    setItems([]);
    setRun(null);
    setChat(null);
    setRoot(null);
    setQuestions([]);
    setCursor(null);
    paged.current = false;
    void refresh();
    const timer = setInterval(() => {
      if (!streamConnected.current && document.visibilityState !== "hidden") void refresh();
    }, 30000);
    return () => {
      clearInterval(timer);
      requestId.current++;
    };
  }, [refresh]);
  useEffect(() => {
    if (live) void refresh();
  }, [live, refresh]);
  useEffect(() => {
    if (signal?.taskId === threadId) void refresh();
  }, [signal, threadId, refresh]);
  useChatEvents(true, (event) => {
    if (event.payload.chatId === threadId) void refresh();
  });
  const earlier = async () => {
    if (!cursor) return;
    try {
      const page = await getThreadTimeline(threadId, cursor);
      if (activeThread.current !== threadId) return;
      paged.current = true;
      setItems((current) => mergeThreadItems(current, page.items));
      setCursor(page.nextCursor);
    } catch {
      setError("Could not load earlier messages");
    }
  };
  const agentName = threadAgentName(items, run);
  useChatTarget(questions);

  if (loading)
    return (
      <div role="status" className="p-4 text-sm text-muted-foreground">
        Loading thread…
      </div>
    );
  return (
    <section aria-label="Agent thread" className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex items-center gap-2 border-b px-4 py-3">
        {onBack && (
          <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back to group">
            <ArrowLeft className="size-4" />
          </Button>
        )}
        <div>
          <h2 className="text-sm font-medium">Thread · {chat?.parent?.title ?? "Conversation"}</h2>
          <p className="text-xs text-muted-foreground">{chat?.title}</p>
        </div>
      </header>
      {error && (
        <div role="alert" className="flex items-center gap-2 p-3 text-sm">
          {error}
          <Button variant="ghost" onClick={() => void refresh()}>
            <RefreshCw className="size-4" />
            Retry
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {root && (
          <div className="sticky top-0 z-10 mb-4 rounded-lg border bg-card p-3">
            <p className="mb-2 text-xs text-muted-foreground">Original message</p>
            <ChatMessage message={root} viewerId={viewerId} chatId={threadId} />
          </div>
        )}
        {cursor && (
          <Button variant="ghost" onClick={() => void earlier()}>
            Load earlier
          </Button>
        )}
        <div className="flex flex-col gap-3">
          {visibleThreadItems(
            items,
            root,
            questions.map((q) => q.id),
          ).map((message) => (
            <ChatMessage
              key={`${message.origin}:${message.id}`}
              message={message}
              viewerId={viewerId}
              chatId={threadId}
              bodySlot={
                <>
                  <ThreadAgentContent
                    message={message}
                    canEdit={chat?.canEdit ?? false}
                    toolResult={(() => {
                      const event = message.agentEvent?.content;
                      if (event?.type !== "tool_use") return undefined;
                      const result = items.find(
                        (item) =>
                          item.agentEvent?.content.type === "tool_result" &&
                          item.agentEvent.content.toolUseId === event.toolUseId,
                      )?.agentEvent?.content;
                      return result?.type === "tool_result" ? result : undefined;
                    })()}
                  />
                  {message.answeredByName && (
                    <p className="mt-2 text-xs text-muted-foreground">Answered by {message.answeredByName}</p>
                  )}
                </>
              }
            />
          ))}
        </div>
        <div className="mt-4 flex flex-col gap-3">
          {questions.map((q) => (
            <div key={q.id} data-question-id={q.id}>
              <p className="mb-2 text-xs text-muted-foreground">
                {q.n} of {q.of}
              </p>
              <QuestionCard
                sessionId={q.sessionId}
                question={{
                  type: "agent_question",
                  questionId: q.id,
                  header: q.header,
                  question: q.question,
                  options: q.options,
                  multiSelect: q.multiSelect,
                  allowFreeText: q.allowFreeText,
                  status: "pending",
                }}
                readOnly={!chat?.canEdit}
                readOnlyLabel="You need edit access to answer"
              />
            </div>
          ))}
        </div>
      </div>
      {chat && (
        <div
          className={cn(
            "border-t p-3",
            mobileViewport && PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS,
            mobileViewport && !keyboardOpen && MOBILE_NAV_COMPOSER_RESERVE_CLASS,
          )}
        >
          {!chat.canEdit && (
            <p className="mb-2 text-xs text-muted-foreground">
              View only · You need edit access to reply or run agents.
            </p>
          )}
          <ChatComposer
            chat={chat}
            placeholder={`Reply to ${agentName}…`}
            disabled={!chat.canEdit}
            onSent={() => void refresh()}
          />
        </div>
      )}
    </section>
  );
}
