import type { MouseEvent } from "react";
import { Link } from "react-router-dom";
import type { HomeTask } from "@/api/home";
import { Item } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { TaskBillingHoldBanner } from "@/lib/billing/task-billing-hold";
import { displayPaths } from "@/lib/display-paths";
import { formatRelativeDate } from "@/lib/relative-date";
import { chatTabTarget, middleClickProps } from "@/lib/tab-targets";
import { useTabsStore } from "@/stores/tabs-store";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { useAuthStore } from "../../stores/auth-store";
import { HomeTaskCardMenu, type HomeTaskMove } from "./home-task-card-actions";
import { type HomeTaskHold, HomeTaskHoldAction, useHomeTaskHold } from "./home-task-hold";
import { TaskAssigneeChip, TaskMetadata, taskStateBadge } from "./home-task-presentation";
import type { HomeRefreshOptions } from "./use-home";
import { TASK_LINK_ATTRIBUTE } from "./use-home-card-drag";

interface HomeTaskCardProps {
  task: HomeTask;
  /** Null hides every move affordance. */
  move: HomeTaskMove | null;
  /** This card is being dragged, or waits in Done while its rating dialog is open. */
  dragging: boolean;
  /** Came back to this column after its move did not hold: it fades in once, on mount. */
  returning?: boolean;
  onOpen: (task: HomeTask) => void;
  onToggleRead: (task: HomeTask) => void;
  onOpenPreviousWorkspace: (task: HomeTask, url: string | null) => void;
  /** Reads the board again: a held task started (released from focus protection), or changed under Start task. */
  onRefresh: (options?: HomeRefreshOptions) => void;
  /** An On hold Talent card the Marketplace won't resume for a plan reason: its badge and button. */
  talentHold?: TaskBillingHoldBanner | null;
}

/**
 * One task on My Tasks: title and when, who as a chip (provider mark or talent avatar, with the
 * unread dot), and its state as badges. The card carries only what helps choose what to open next;
 * the conversation, the type and the project live one click away.
 */
export function HomeTaskCard(props: HomeTaskCardProps) {
  // Only a held card reads billing: the board can hold dozens of cards and most have no hold.
  return props.task.hold ? <HeldHomeTaskCard {...props} /> : <HomeTaskCardView {...props} hold={null} />;
}

function HeldHomeTaskCard(props: HomeTaskCardProps) {
  return <HomeTaskCardView {...props} hold={useHomeTaskHold(props.task, props.onRefresh)} />;
}

function HomeTaskCardView({
  task,
  move,
  dragging,
  returning = false,
  onOpen,
  onToggleRead,
  onOpenPreviousWorkspace,
  hold: billingHold,
  talentHold = null,
}: HomeTaskCardProps & { hold: HomeTaskHold | null }) {
  // A saved-without-a-plan task and an On hold Talent task never meet: the first has no Marketplace task yet.
  const splitTasks = useAuthStore((state) => isChatV1Enabled(state.user));
  const hold: Pick<HomeTaskHold, "state" | "action"> | null = billingHold ?? talentHold;
  const handleLink = (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen(task);
  };

  // A card whose only state is its column renders no state line, so its description skips it.
  const showsState = taskStateBadge(task, hold?.state ?? null) !== null;
  const surface = move?.dragSurface ?? null;
  // Shown only: the stored title stays as written.
  const shownTitle = displayPaths(task.title);
  return (
    <li
      data-testid={`task-card-${task.id}`}
      data-task-id={task.id}
      // A movable card drags from anywhere on it with a fine pointer. The browser's own link and
      // text drag would cancel that gesture, so a draggable card turns both off.
      onPointerDown={surface?.onPointerDown}
      onClickCapture={surface?.onClickCapture}
      onDragStart={surface ? (event) => event.preventDefault() : undefined}
      className={cn(
        "transition-opacity duration-200 motion-reduce:transition-none",
        surface && "select-none lg:cursor-grab lg:active:cursor-grabbing",
        dragging && "opacity-40",
        returning && "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95",
      )}
    >
      <Item
        variant="outline"
        className="relative isolate block! rounded-lg! border-border/70! bg-card p-0! shadow-xs max-lg:rounded-2xl! transition-shadow hover:shadow-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring"
      >
        <Link
          to={`/tasks/${encodeURIComponent(task.id)}`}
          {...{ [TASK_LINK_ATTRIBUTE]: "" }}
          // Announced as the title, with the state as its description, rather than every word
          // on the card run together.
          aria-labelledby={`${task.id}-title`}
          // `aria-labelledby` overrides the link's name and `aria-describedby` its description,
          // so every id here is a piece of the card that would otherwise go unannounced. On main
          // the whole card body was the name; naming it by title and describing it by state is
          // the right shape, but it silently dropped the assignee, the unread dot and the time,
          // which only a reference brings back.
          aria-describedby={`${task.id}-assignee ${task.id}-time${showsState ? ` ${task.id}-state` : ""}${splitTasks && (task.chatCount ?? 0) > 1 ? ` ${task.id}-chats` : ""}`}
          onClick={handleLink}
          // The wheel opens an in-app tab in the background, as in the sidebar, not a browser tab.
          {...middleClickProps(() => useTabsStore.getState().openTab(chatTabTarget(task), { background: true }))}
          // The padding lives on the link, so the whole card opens the task; the menu is painted
          // above it. A draggable card shows the grab hand over the link, not the link's pointer.
          className={cn("block px-4 pt-3.5 pb-3.5 outline-none", surface && "lg:cursor-grab lg:active:cursor-grabbing")}
        >
          <div className="flex min-w-0 items-start gap-3">
            <span
              id={`${task.id}-title`}
              title={shownTitle}
              className={cn(
                "line-clamp-2 min-w-0 flex-1 text-sm leading-5 text-foreground",
                task.unread ? "font-semibold" : "font-medium",
              )}
            >
              {shownTitle}
            </span>
            <span
              id={`${task.id}-time`}
              className="shrink-0 whitespace-nowrap text-xs leading-5 text-muted-foreground max-lg:hidden"
            >
              {formatRelativeDate(task.lastActivityAt)}
            </span>
            {task.unread && (
              // The unread mark sits on the card's corner; the chip names it for screen readers.
              <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full bg-destructive" />
            )}
          </div>
          <div className="mt-1.5 flex min-w-0 items-center gap-1.5 pr-10">
            <TaskAssigneeChip task={task} id={`${task.id}-assignee`} />
            {/* Phone: the time follows who is on it; the described time above serves screen readers. */}
            <span aria-hidden className="shrink-0 whitespace-nowrap text-xs text-muted-foreground lg:hidden">
              · {formatRelativeDate(task.lastActivityAt)}
            </span>
          </div>
          {splitTasks && (task.chatCount ?? 0) > 1 ? (
            <p id={`${task.id}-chats`} className="mt-1.5 text-xs text-muted-foreground">
              {task.chatCount} chats
            </p>
          ) : null}
          <div className="mt-2.5 pr-10 empty:hidden">
            <TaskMetadata task={task} holdState={hold?.state ?? null} id={`${task.id}-state`} />
          </div>
        </Link>
        {/* Outside the link, so pressing either starts the task or goes to Plans instead of opening it. */}
        <div className="-mt-1 px-4 pb-3.5 empty:hidden">
          <HomeTaskHoldAction task={task} billingHold={billingHold} hold={hold} />
        </div>
        <div className="absolute right-3 bottom-3.5 flex h-5 items-center">
          <HomeTaskCardMenu
            task={task}
            previousWorkspaceUrl={task.previousWorkspaceUrl}
            move={move}
            onOpen={onOpen}
            onToggleRead={onToggleRead}
            onOpenPreviousWorkspace={onOpenPreviousWorkspace}
          />
        </div>
      </Item>
    </li>
  );
}
