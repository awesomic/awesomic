import { Loader2Icon } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import type { AgentEventEnvelope, AgentEventPayload, RuntimeBackendKind } from "../../api/agent-session";
import { fetchSessionMessages } from "../../api/session-messages";
import type { TaskConversationToolGroup } from "../../api/task-conversation";
import { useSecondClock } from "../../hooks/use-second-clock";
import { formatDuration } from "../../lib/agent-session-timeline";
import { isStoppedSubAgent } from "../../lib/sub-agent-status";
import { ownToolGroupSteps } from "../../lib/tool-group-own-steps";
import { summarizeToolCalls } from "../../lib/turn-work-preview";
import { ChevronRightIcon } from "../icons";
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";
import { AssistantMarkdown } from "./AgentChatView";
import { RuntimeProvenanceLine } from "./RuntimeProvenanceLine";
import { renderWithSubAgentRuns } from "./SubAgentRunCard";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolUseCard } from "./ToolUseCard";

interface ToolGroupRowProps {
  /** The row's group: one stored group, or the sum of several that sit next to each other. */
  item: TaskConversationToolGroup;
  /** The stored groups `item` sums, in order; a row of one stored group leaves this out. */
  parts?: readonly TaskConversationToolGroup[] | undefined;
  /**
   * The group is history, not the tail of a running turn: a call without a
   * result there was cut off and never shows as running.
   */
  settled: boolean;
  /** Mounts open, loading its steps: the reader opened it before it scrolled out of the windowed history. */
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onFileClick: ((path: string) => void) | undefined;
  /** When the work ended (the next drawn row's start); without it the row shows no duration. */
  endedAt?: string | undefined;
  /** Where the turn ran, shown at the foot of the open row instead of as a chip of its own. */
  runtime?: RuntimeBackendKind | undefined;
}

type ToolResultPayload = Extract<AgentEventPayload, { type: "tool_result" }>;

const SUB_AGENT_KIND_LABELS = { started: "started", completed: "finished", errored: "failed" } as const;

function countLabel(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** "Worked for 2m 14s" once finished, "Working" while a call may still run. */
function toolGroupHeadline(item: TaskConversationToolGroup, running: boolean, nowMs: number, endedAt?: string): string {
  const startMs = Date.parse(item.createdAt);
  if (running) {
    return Number.isFinite(startMs) ? `Working · ${formatDuration(nowMs - startMs)}` : "Working";
  }
  const endMs = endedAt === undefined ? Number.NaN : Date.parse(endedAt);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs
    ? `Worked for ${formatDuration(endMs - startMs)}`
    : "Worked";
}

/**
 * What the run did, in the words of the live Summary: "Reviewed 5 files · Ran 2 commands". A server that sends no
 * per-tool counts gets "43 steps". Empty when the run only thought.
 * Helpers are not counted: the stored sub-agent rows also stand for background commands, and each one is
 * written twice (started, finished), so the number would not say how many helpers worked.
 */
/** Parts shown on the quiet line; the rest fold into "N more activities". */
const META_PARTS = 2;

function toolGroupMeta(item: TaskConversationToolGroup): string {
  if (item.callCount === 0) return "";
  const summary = item.toolCalls?.length ? summarizeToolCalls(item.toolCalls, META_PARTS) : "";
  return summary || countLabel(item.callCount, "step", "steps");
}

/**
 * One quiet line for a turn's work: "Worked for 2m 14s · Reviewed 5 files · Ran 2 commands". Open, it shows
 * everything that happened, call by call.
 * A collapsed run of tool, thinking, and sub-agent rows from chat history.
 * The detail loads from the session's seq range on first open and stays cached.
 * A group still being written keeps its id and grows: it stays open, keeps its
 * loaded steps, and loads only the new range (now if open, else on next open).
 */
export function ToolGroupRow({
  item,
  parts,
  settled,
  defaultOpen = false,
  onOpenChange,
  onFileClick,
  endedAt,
  runtime,
}: ToolGroupRowProps): ReactElement {
  const running = !settled;
  const nowMs = useSecondClock(running);
  const meta = toolGroupMeta(item);
  const [open, setOpen] = useState(defaultOpen);
  const groups = parts ?? [item];

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  return (
    <Collapsible open={open} onOpenChange={handleOpenChange} data-testid="tool-group-row">
      <CollapsibleTrigger className="group -ml-1 flex min-h-11 w-fit max-w-full min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-0">
        <ChevronRightIcon className="size-3 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
        {running ? (
          <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-running motion-safe:animate-pulse" />
        ) : null}
        <span className="shrink-0 font-medium">{toolGroupHeadline(item, running, nowMs, endedAt)}</span>
        {meta ? <span className="min-w-0 truncate text-xs text-muted-foreground/70">· {meta}</span> : null}
      </CollapsibleTrigger>
      {/* Kept mounted while closed (and hidden by its state) so each part keeps the steps it loaded across a close and an open. */}
      <CollapsibleContent
        forceMount
        className="mt-1 ml-1.5 min-w-0 space-y-1.5 border-l border-border pl-4 data-[state=closed]:hidden"
      >
        <div className="max-h-112 min-w-0 space-y-1.5 overflow-y-auto pr-2">
          {groups.map((group, index) => (
            <ToolGroupPart
              key={group.id}
              group={group}
              open={open}
              // Only the last part can be the running turn's tail; an earlier part is history.
              settled={settled || index < groups.length - 1}
              onFileClick={onFileClick}
            />
          ))}
        </div>
        {runtime ? (
          <div className="border-t border-border pt-2">
            <RuntimeProvenanceLine
              runtime={runtime}
              className="inline-flex min-w-0 items-center text-xs text-muted-foreground/70"
            />
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * One stored tool group of the row: its steps load from its own seq range on first open and stay cached.
 * A group still being written grows: it keeps its loaded steps and loads only the new range (now if
 * open, else on next open). Parts load apart, so a call between two parts never lands in either.
 */
function ToolGroupPart({
  group,
  open,
  settled,
  onFileClick,
}: {
  group: TaskConversationToolGroup;
  open: boolean;
  settled: boolean;
  onFileClick: ((path: string) => void) | undefined;
}): ReactElement | null {
  const [messages, setMessages] = useState<AgentEventEnvelope[] | null>(null);
  const [nextFromSeq, setNextFromSeq] = useState<number | null>(group.fromSeq);
  // Steps are loaded through this seq once a range's last page lands.
  const [loadedToSeq, setLoadedToSeq] = useState(group.fromSeq - 1);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const requestRef = useRef<AbortController | null>(null);

  useEffect(() => () => requestRef.current?.abort(), []);

  const load = async (fromSeq: number) => {
    const controller = new AbortController();
    const toSeq = group.toSeq;
    requestRef.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const page = await fetchSessionMessages(group.sessionId, { fromSeq, toSeq, signal: controller.signal });
      if (controller.signal.aborted) return;
      setMessages((prior) => [...(prior ?? []), ...page.messages]);
      setNextFromSeq(page.nextFromSeq);
      if (page.nextFromSeq === null) setLoadedToSeq(toSeq);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: a group loads when the row opens (or mounts open); a failed load waits for its Retry.
  useEffect(() => {
    if (open && messages === null && !loading) void load(group.fromSeq);
  }, [open]);

  const grew = messages !== null && nextFromSeq === null && loadedToSeq < group.toSeq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `load` is rebuilt each render; the trigger is the group growing past its loaded steps.
  useEffect(() => {
    if (open && grew && !loading && !failed) void load(loadedToSeq + 1);
  }, [open, grew, loading, failed, loadedToSeq]);

  return (
    <>
      {messages ? (
        <ToolGroupMessages
          messages={messages}
          steps={ownToolGroupSteps(messages, group)}
          hasMore={nextFromSeq !== null || grew}
          settled={settled}
          onFileClick={onFileClick}
        />
      ) : null}
      {loading ? (
        <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2Icon className="size-3 animate-spin" />
          Loading steps…
        </div>
      ) : failed ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>Couldn't load these steps.</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              void load(nextFromSeq ?? loadedToSeq + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : messages !== null && nextFromSeq !== null ? (
        <Button type="button" variant="ghost" size="sm" onClick={() => void load(nextFromSeq)}>
          Show more steps
        </Button>
      ) : null}
    </>
  );
}

function ToolGroupMessages({
  messages,
  steps,
  hasMore,
  settled,
  onFileClick,
}: {
  messages: readonly AgentEventEnvelope[];
  /** The group's own steps out of `messages`; the rest only supply results. */
  steps: readonly AgentEventEnvelope[];
  /** A missing result may sit on a later page; only the last page can show a call still running. */
  hasMore: boolean;
  settled: boolean;
  onFileClick: ((path: string) => void) | undefined;
}): ReactElement {
  const resultsByParentId = new Map<string, ToolResultPayload>();
  const resultsByToolUseId = new Map<string, ToolResultPayload>();
  for (const envelope of messages) {
    if (envelope.content.type !== "tool_result") continue;
    if (envelope.parentId) resultsByParentId.set(envelope.parentId, envelope.content);
    resultsByToolUseId.set(envelope.content.toolUseId, envelope.content);
  }
  const renderOne = (envelope: AgentEventEnvelope): ReactElement | null => {
    const payload = envelope.content;
    if (payload.type === "tool_use") {
      const result = resultsByParentId.get(envelope.id) ?? resultsByToolUseId.get(payload.toolUseId);
      return (
        <ToolUseCard
          key={envelope.id}
          toolName={payload.toolName}
          input={payload.input}
          pending={!result && !hasMore && !settled}
          stoppedWithoutResult={!result && !hasMore && settled}
          defaultOpen={false}
          {...(result ? { result: result.output, isError: result.isError } : {})}
        />
      );
    }
    if (payload.type === "thinking") {
      return (
        <ThinkingBlock
          key={envelope.id}
          text={payload.text}
          sessionId={envelope.sessionId}
          onFileClick={onFileClick}
          ContentRenderer={AssistantMarkdown}
        />
      );
    }
    if (payload.type === "sub_agent") {
      return (
        <p key={envelope.id} className="text-xs text-muted-foreground">
          Sub-agent {payload.agentName} {isStoppedSubAgent(payload) ? "stopped" : SUB_AGENT_KIND_LABELS[payload.kind]}
        </p>
      );
    }
    return null;
  };
  // A run_agent child folds into the same card the live chat shows; one cut off in history reads as stopped.
  // A run_agent child's reply already shows as its own chat row in history; leaving it out here keeps the card
  // from drawing a Result this renderer cannot fill (it draws no messages) and from showing the reply twice.
  const cardSteps = steps.filter((envelope) => !(envelope.content.type === "message" && envelope.subagentId));
  return <>{renderWithSubAgentRuns(cardSteps, renderOne, settled)}</>;
}
