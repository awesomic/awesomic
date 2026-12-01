import { Flag, RotateCcw } from "lucide-react";
import { type ReactElement, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import { useOpenedOnce } from "@/hooks/use-opened-once";
import { copyText } from "@/lib/clipboard";
import type { AgentSessionStatus } from "../../api/agent-session";
import { resetSessionToMessage } from "../../api/agent-session";
import { duplicateAndOpenChat } from "../../lib/duplicate-chat";
import { resetWatermark } from "../../providers/seq-watermark";
import { useAuthStore } from "../../stores/auth-store";
import { useChatSessionStore } from "../../stores/chat-session-store";
import { useTaskStore } from "../../stores/task-store";
import { ReportContentDialog } from "../content-reports/ReportContentButton";
import { CheckIcon, CopyIcon, DuplicateIcon, MoreHorizontalIcon } from "../icons";
import {
  Button,
  ConfirmDialog,
  DeferredTooltip,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui";
import { useIsPeopleChatNote } from "./chat-message-parts";
import { MessageActionSlot } from "./InstantReadBoot";

/**
 * A message action under a finger: the icon keeps its 32px chip, and an invisible
 * frame around it takes the tap at 44px. `MessageActionSlot` spaces the row so
 * neighbouring frames meet rather than overlap.
 */
const MESSAGE_ACTION_TOUCH_CLASS =
  "pointer-coarse:relative pointer-coarse:size-8! pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 pointer-coarse:after:content-['']";

/**
 * The actions under one chat message: copy, reset to here, and the ⋯ menu.
 * Rendered by both the live transcript and the durable task timeline.
 */
export function MessageCopyButton({
  sessionId,
  messageId,
  text,
  align,
  idleLabel,
  copiedLabel,
  idleTooltip,
  sessionStatus,
  taskId,
  resetMode: requestedResetMode = "active",
  onReset,
}: {
  sessionId: string;
  messageId: string;
  text: string;
  align: "start" | "end";
  idleLabel: string;
  copiedLabel: string;
  idleTooltip: string;
  /**
   * The one resolved agent status. This leaf renders from BOTH the active
   * transcript and the durable task timeline, so it takes the status as a prop
   * rather than reading a store slice one of those two hosts does not own.
   */
  sessionStatus: AgentSessionStatus | null;
  taskId?: string;
  resetMode?: "active" | "archived" | "hidden";
  onReset?: (sessionId: string, messageId: string) => Promise<void>;
}): ReactElement {
  const signedIn = useAuthStore((state) => Boolean(state.user));
  const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Here, not in the menu item: closing the menu mid-duplicate must not offer a second duplicate.
  const [duplicating, setDuplicating] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  // Each dialog mounts the first time it opens and stays for its closing
  // animation: a closed radix dialog under every message of a long chat is
  // thousands of components re-rendering whenever the chat's tab comes back.
  const confirmMounted = useOpenedOnce(confirmOpen);
  const reportMounted = useOpenedOnce(reportOpen);
  const replaceSessionEnvelopes = useChatSessionStore((state) => state.replaceSessionEnvelopes);
  // A reset is only valid from a settled session — the backend rejects it while
  // a turn is in flight (queued/running/awaiting a question). Gate the affordance
  // so the user can't fire a destructive confirm that's doomed to 409.
  const isBusy = sessionStatus === "queued" || sessionStatus === "running" || sessionStatus === "awaiting_user";
  // A person's message in an assigned task's chat keeps Copy only: resetting to it means nothing to people.
  const resetMode = useIsPeopleChatNote() ? "hidden" : requestedResetMode;
  const resetDisabled = resetting || isBusy || resetMode !== "active";

  const handleCopy = async () => {
    const outcome = await copyText(text);
    setCopied(outcome === "copied");
    if (outcome === "copied") window.setTimeout(() => setCopied(false), 1400);
    // The message is on screen, so the toast only says how to copy it by hand.
    else showManualCopyToast(null);
  };

  const performReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      if (onReset) {
        await onReset(sessionId, messageId);
      } else {
        const result = await resetSessionToMessage(sessionId, messageId);
        resetWatermark(`chat:${sessionId}`);
        replaceSessionEnvelopes(result.sessionId, result.envelopes);
      }
      toast.success("Chat reset to this message");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not reset chat");
    } finally {
      setResetting(false);
    }
  };

  const canDuplicate = align === "start" && Boolean(taskId);
  // Any signed-in viewer can report an AI reply (start-aligned), on every platform (App Review 1.2).
  // It sits in the row itself, not the ⋯ menu, so nobody has to hunt for it.
  const canReport = align === "start" && signedIn;

  return (
    <MessageActionSlot align={align}>
      <DeferredTooltip side="bottom" content={copied ? "Copied" : idleTooltip}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className={`text-muted-foreground hover:bg-muted hover:text-foreground ${MESSAGE_ACTION_TOUCH_CLASS}`}
          aria-label={copied ? copiedLabel : idleLabel}
          onClick={handleCopy}
        >
          {/* A touch screen has no tooltip to say "Copied", so the icon does. */}
          {copied ? (
            <CheckIcon className="size-3 pointer-coarse:size-4" />
          ) : (
            <CopyIcon className="size-3 pointer-coarse:size-4" />
          )}
        </Button>
      </DeferredTooltip>
      {canReport ? (
        <DeferredTooltip side="bottom" content="Report response">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className={`size-5 text-muted-foreground hover:bg-muted hover:text-foreground ${MESSAGE_ACTION_TOUCH_CLASS}`}
            aria-label="Report response"
            onClick={() => setReportOpen(true)}
          >
            <Flag className="size-3 pointer-coarse:size-4" />
          </Button>
        </DeferredTooltip>
      ) : null}
      {resetMode !== "hidden" ? (
        <DeferredTooltip
          side="bottom"
          content={
            resetMode === "archived"
              ? "Reset is available only in the current provider session"
              : isBusy
                ? "Stop the agent to reset"
                : "Reset to here"
          }
        >
          {/* Wrap in a span so the tooltip still fires while the button is disabled
              (a disabled <button> swallows pointer events from the trigger). */}
          <span className="inline-flex">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className={`size-5 text-muted-foreground hover:bg-muted hover:text-foreground ${MESSAGE_ACTION_TOUCH_CLASS}`}
              aria-label="Reset chat to this message"
              onClick={() => setConfirmOpen(true)}
              disabled={resetDisabled}
            >
              <RotateCcw className="size-3 pointer-coarse:size-4" />
            </Button>
          </span>
        </DeferredTooltip>
      ) : null}
      {canDuplicate ? (
        <DropdownMenu modal={false}>
          <DeferredTooltip side="bottom" content="More">
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={`size-5 text-muted-foreground hover:bg-muted hover:text-foreground ${MESSAGE_ACTION_TOUCH_CLASS}`}
                aria-label="More actions"
              >
                <MoreHorizontalIcon className="size-3 pointer-coarse:size-4" />
              </Button>
            </DropdownMenuTrigger>
          </DeferredTooltip>
          <DropdownMenuContent align="start" className="min-w-44">
            {taskId ? (
              <DuplicateChatMenuItem taskId={taskId} duplicating={duplicating} onDuplicatingChange={setDuplicating} />
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {confirmMounted ? (
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title="Reset chat to this message?"
          description="Messages after this one are permanently deleted and the agent continues with a fresh context from here. This can't be undone."
          confirmLabel="Reset"
          destructive
          onConfirm={performReset}
        />
      ) : null}
      {canReport && reportMounted ? (
        <ReportContentDialog
          target={{ type: "agent_message", id: messageId }}
          open={reportOpen}
          onOpenChange={setReportOpen}
        />
      ) : null}
    </MessageActionSlot>
  );
}

/**
 * The ⋯ menu's "Duplicate chat". Its own component because `useNavigate`
 * re-renders on every location change: in each message's action row it
 * re-rendered every message of a long chat per navigation, while here it lives
 * only while the menu is open.
 */
function DuplicateChatMenuItem({
  taskId,
  duplicating,
  onDuplicatingChange,
}: {
  taskId: string;
  duplicating: boolean;
  onDuplicatingChange: (duplicating: boolean) => void;
}): ReactElement {
  const navigate = useNavigate();
  const duplicateTask = useTaskStore((state) => state.duplicateTask);

  const handleDuplicate = async () => {
    if (duplicating) return;
    onDuplicatingChange(true);
    try {
      await duplicateAndOpenChat({
        duplicateTask: () => duplicateTask(taskId),
        navigate,
      });
    } finally {
      onDuplicatingChange(false);
    }
  };

  return (
    <DropdownMenuItem
      disabled={duplicating}
      onSelect={(event) => {
        // Keep the menu open so the loading state stays visible until
        // the new tab takes focus.
        event.preventDefault();
        void handleDuplicate();
      }}
    >
      <DuplicateIcon className="size-4" />
      <span className="whitespace-nowrap">{duplicating ? "Duplicating…" : "Duplicate chat"}</span>
    </DropdownMenuItem>
  );
}
