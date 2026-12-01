import { cva } from "class-variance-authority";
import { XIcon } from "lucide-react";
import { type CSSProperties, memo } from "react";
import type { PointerDragHandlers } from "../../hooks/use-pointer-drag";
import { viewTabLabel } from "../../lib/chat-view-tabs";
import { useProjectStore } from "../../stores/project-store";
import type { TabDescriptor } from "../../stores/tabs-store";
import { useTaskStore } from "../../stores/task-store";
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../ui";
import { cn } from "../ui/cn";
import { TabIcon, TabStateMarker } from "./TabIcon";
import { TabMenuContent } from "./TabMenu";
import { tabTitle, tabTooltipRows } from "./tab-meta";
import { useTabChat } from "./use-tab-chat";
import { viewTabIcon } from "./view-tab-icon";

/** Marks the close control so a drag gesture can tell it apart from the tab body. */
export const TAB_CLOSE_ATTR = "data-tab-close";
/** Marks a tab's slot in the strip, so a release can name where it landed. */
export const TAB_SLOT_ATTR = "data-tab-slot";
/** Marks a chip with its tab id, for the strip's motion to find it after a re-render. */
export const TAB_ID_ATTR = "data-tab-id";
/** Marks the half of a split chip that holds the focus. */
const TAB_HALF_FOCUSED_ATTR = "data-half-focused";

/**
 * A tab drags by its whole trigger, and the close control sits inside it. A
 * drag must not start from that control: pressing close and nudging the pointer
 * would otherwise turn a close into a tab drag. Let the close control keep its
 * own click.
 */
export function dragPropsSparingCloseControl(
  handleProps: PointerDragHandlers["handleProps"],
): PointerDragHandlers["handleProps"] {
  return {
    onPointerDown: (event) => {
      if ((event.target as Element | null)?.closest(`[${TAB_CLOSE_ATTR}]`)) return;
      handleProps.onPointerDown(event);
    },
  };
}

/**
 * How a tab reads in the strip. Only the focused tab sits on the strip's
 * sliding highlight, so a grey chip always means "you are here". A tab shown in
 * another pane reads as any other tab, and an unread chat is heavier with its
 * unread dot, never tinted.
 */
const DRAGGING = {
  strip: "pointer-events-none z-20 scale-[0.98] bg-background text-foreground shadow-lg ring-1 ring-border",
  lifted: "pointer-events-none opacity-35",
  none: "transition-[color,background-color,opacity] duration-150",
} as const;

const chipVariants = cva(
  "group relative h-8 not-phone:pointer-coarse:h-10 min-w-0 max-w-56 flex-none gap-2 rounded-lg border-0 bg-transparent px-3 text-sm font-medium text-foreground/65 shadow-none aria-[selected=true]:bg-transparent aria-[selected=true]:shadow-none",
  {
    variants: {
      state: {
        focused: "text-foreground aria-[selected=true]:text-foreground",
        visible: "hover:bg-muted/50 hover:text-foreground",
        idle: "hover:bg-muted/50 hover:text-foreground",
      },
      unread: {
        true: "font-semibold text-foreground",
        false: "",
      },
      dragging: DRAGGING,
    },
    defaultVariants: { state: "idle", unread: false, dragging: "none" },
  },
);

/**
 * A split chip is one tab: the whole of it takes the tint and the hover a single tab takes, whichever half
 * the pointer is on. The halves carry no background of their own, only their text and their close control.
 */
const splitChipVariants = cva("group/tab flex h-8 not-phone:pointer-coarse:h-10 flex-none items-center rounded-lg", {
  variants: {
    state: {
      focused: "",
      visible: "hover:bg-muted/50",
      idle: "hover:bg-muted/50",
    },
    unread: { true: "", false: "" },
    dragging: DRAGGING,
  },
  defaultVariants: { state: "idle", unread: false, dragging: "none" },
});

/** The text of a half. In the focused chip the half that holds the focus is full strength and the other is quieter. */
const halfVariants = cva(
  "group relative h-full min-w-0 flex-none gap-2 border-0 bg-transparent px-3 text-sm font-medium shadow-none aria-[selected=true]:bg-transparent aria-[selected=true]:shadow-none transition-colors duration-150",
  {
    variants: {
      tone: {
        focused: "text-foreground aria-[selected=true]:text-foreground",
        dim: "text-foreground/65 group-hover/tab:text-foreground",
        visible: "text-foreground/65 group-hover/tab:text-foreground",
        idle: "text-foreground/65 group-hover/tab:text-foreground",
      },
      unread: { true: "font-semibold text-foreground", false: "" },
    },
    defaultVariants: { tone: "idle", unread: false },
  },
);

export interface TabChipProps {
  tab: TabDescriptor;
  index: number;
  state: "focused" | "visible" | "idle";
  /**
   * The chat's view shown beside it, when the chat has one: the chip is then a split, as a browser's split
   * tab is, holding the chat and the view side by side, each half with its own title. It has one close
   * control, which closes the chat with all its views.
   */
  view?: TabDescriptor | null;
  /** Which half holds the focus when the chip does. */
  focusedHalf?: "chat" | "view";
  dragging: "strip" | "lifted" | "none";
  closable: boolean;
  style: CSSProperties | undefined;
  /** The strip's drag gesture; stable, so a chip re-renders only for its own changes. */
  drag: (index: number) => PointerDragHandlers;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  /** Closes the view's half alone; the chat and its other views stay. */
  onCloseView?: (id: string) => void;
}

/** The tone of one half of a split chip: the focused chip splits it between the half that holds the focus and the other. */
function halfTone(
  state: TabChipProps["state"],
  focusedHalf: "chat" | "view",
  half: "chat" | "view",
): "focused" | "dim" | "visible" | "idle" {
  if (state !== "focused") return state;
  return focusedHalf === half ? "focused" : "dim";
}

/** A tab's edge hairline, as a browser draws one: gone beside the focused tab, the hovered one, and the last. */
const TAB_DIVIDER =
  "before:pointer-events-none before:absolute before:top-1/2 before:right-0 before:h-4 before:w-px before:-translate-y-1/2 before:bg-foreground/15 before:transition-opacity before:duration-150 before:content-[''] last:before:hidden hover:before:opacity-0 data-[active]:before:opacity-0 [&:has(+[data-active])]:before:opacity-0 [&:has(+:hover)]:before:opacity-0";

/**
 * One size, shrinking together as the strip fills: a single tab is 220px wide at full size, a split chip, which
 * holds two, 352px. The strip sums these for the width of its list, so they are named once, here.
 */
export const TAB_BASIS_REM = 13.75;
export const SPLIT_BASIS_REM = 22;
const TAB_SIZE =
  "@container/chip min-w-9 shrink grow-0 max-w-none gap-1.5 px-2 data-[active]:min-w-24 @max-[56px]/chip:justify-center";
const SPLIT_SIZE = "@container/chip relative min-w-26 shrink grow-0";
/**
 * As the tabs crowd, what a tab gives up goes in order, as a browser's do: first the close control of a tab that
 * is not the focused one (it is closed from its menu, a middle click, or after focusing it), then the marker,
 * then the title, which leaves the icon. The focused tab keeps its close, and is given room for it.
 */
const CLOSE_HIDES = "@max-[92px]/chip:hidden";
const MARKER_HIDES = "@max-[70px]/chip:hidden";
const TITLE_HIDES = "@max-[56px]/chip:hidden";
const SPLIT_CLOSE_HIDES = "@max-[150px]/chip:hidden";
const SPLIT_TITLE_HIDES = "@max-[120px]/chip:hidden";

/**
 * A tab's close control, always in sight and lighter on a tab that is not the focused one. Inside a tab's button it is a `span` that keeps its gesture out of the tab; on a split chip it is a
 * plain button after both halves and closes the chip whole.
 */
export function CloseControl({
  label,
  focused,
  nested,
  onClose,
}: {
  label: string;
  focused: boolean;
  nested: boolean;
  onClose: () => void;
}) {
  const className = cn(
    "app-region-no-drag relative flex size-5 shrink-0 items-center justify-center rounded-md transition-colors duration-150 hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none not-phone:pointer-coarse:size-10",
    focused ? "text-foreground/70" : cn("text-foreground/40", nested ? CLOSE_HIDES : SPLIT_CLOSE_HIDES),
    !nested && "mr-1.5 ml-0.5",
  );
  if (!nested)
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label={`Close ${label}`}
        {...{ [TAB_CLOSE_ATTR]: "" }}
        className={className}
        onClick={onClose}
      >
        <XIcon className="size-3 shrink-0" />
      </Button>
    );
  return (
    // biome-ignore lint/a11y/useSemanticElements: TabsTrigger renders a button, so the keyboard-operable close control cannot be a nested button.
    <span
      role="button"
      tabIndex={0}
      aria-label={`Close ${label}`}
      {...{ [TAB_CLOSE_ATTR]: "" }}
      className={className}
      onMouseDown={(event) => {
        // Radix activates a trigger on mousedown: keep the gesture out of the tab it removes.
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.stopPropagation();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <XIcon className="size-3 shrink-0" />
    </span>
  );
}

export const TabChip = memo(function TabChip({
  tab,
  index,
  state,
  view = null,
  focusedHalf = "chat",
  dragging,
  closable,
  style,
  drag,
  onActivate,
  onClose,
  onCloseView,
}: TabChipProps) {
  const chat = useTabChat(tab);
  const title = tabTitle(tab, chat.task);
  // A chat on screen in any pane is being read; only a tab out of sight is marked unread.
  const unread = chat.unread && state === "idle";
  // Something for the trailing slot to show without being asked: a working agent, an unread chat.
  const hasMarker = chat.running || unread;
  const split = view !== null;
  const chatTone = halfTone(state, focusedHalf, "chat");
  const rootAttrs = { [TAB_SLOT_ATTR]: String(index), [TAB_ID_ATTR]: tab.id };

  const chatHalf = (
    <ContextMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <ContextMenuTrigger asChild>
            <TabsTrigger
              value={tab.id}
              className={
                split
                  ? cn(halfVariants({ tone: chatTone, unread }), "max-w-none flex-[3_1_0%] px-2", "rounded-l-lg")
                  : cn(chipVariants({ state, unread, dragging }), TAB_SIZE, TAB_DIVIDER)
              }
              data-active={!split && state === "focused" ? "" : undefined}
              style={split ? undefined : { flexBasis: `${TAB_BASIS_REM}rem`, ...style }}
              {...(split ? {} : rootAttrs)}
              {...(split && chatTone === "focused" ? { [TAB_HALF_FOCUSED_ATTR]: "" } : {})}
              data-unread={unread ? "" : undefined}
              {...dragPropsSparingCloseControl(drag(index).handleProps)}
              // A tab activates on click, not on press as Radix would: pressing a
              // tab to drag it beside the current view must not first swap the
              // current view for it. A drag's own closing click is swallowed.
              onMouseDown={(event) => {
                if (event.button === 0) event.preventDefault();
              }}
              onClickCapture={drag(index).suppressDragClick}
              onClick={(event) => {
                if (!event.defaultPrevented) onActivate(tab.id);
              }}
              onAuxClick={(event) => {
                if (event.button === 1 && closable) {
                  event.preventDefault();
                  onClose(tab.id);
                }
              }}
            >
              <TabIcon tab={tab} chat={chat} />
              <span className={cn("min-w-0 flex-1 truncate text-left", split ? SPLIT_TITLE_HIDES : TITLE_HIDES)}>
                {title}
              </span>
              {hasMarker && (
                <span className={cn("flex size-4 shrink-0 items-center justify-center", MARKER_HIDES)}>
                  <TabStateMarker tab={tab} chat={chat} unread={unread} />
                </span>
              )}
              {/* A split chip has one close control, after both halves. */}
              {closable && !split && (
                <CloseControl label={title} focused={state === "focused"} nested onClose={() => onClose(tab.id)} />
              )}
            </TabsTrigger>
          </ContextMenuTrigger>
        </TooltipTrigger>
        {dragging === "none" && <TabTooltip tab={tab} title={title} />}
      </Tooltip>
      <TabMenuContent tab={tab} chat={chat} />
    </ContextMenu>
  );
  if (!view) return chatHalf;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is a form control group; this is two tabs in one chip.
    <div
      role="group"
      aria-label={`${title}, split view`}
      data-testid="split-tab"
      style={{ flexBasis: `${SPLIT_BASIS_REM}rem`, ...style }}
      {...rootAttrs}
      data-active={state === "focused" ? "" : undefined}
      className={cn(splitChipVariants({ state, unread, dragging }), SPLIT_SIZE, TAB_DIVIDER)}
    >
      {chatHalf}
      {/* One hairline between the halves: the chip stays one tab, and its two names read apart. */}
      {/* Positioned, or the focused chip's highlight (a positioned layer) paints over it. */}
      <span aria-hidden className="relative h-4 w-px shrink-0 bg-foreground/25" />
      <ViewHalf
        view={view}
        chatTitle={title}
        tone={halfTone(state, focusedHalf, "view")}
        index={index}
        dragging={dragging}
        drag={drag}
        onActivate={onActivate}
        onClose={onCloseView ?? onClose}
      />
      {closable && (
        <CloseControl
          label={`${title} and its views`}
          focused={state === "focused"}
          nested={false}
          onClose={() => onClose(tab.id)}
        />
      )}
    </div>
  );
});

/**
 * The second half of a split chip: the chat's view shown beside it (Preview, Files, …), named as the split's
 * own tab names it. It is the view the split is showing, so it does not repeat in the chat's title; the
 * chat's other open views stay inner tabs of the split. Its close control closes this view alone.
 */
function ViewHalf({
  view,
  chatTitle,
  tone,
  index,
  dragging,
  drag,
  onActivate,
  onClose,
}: {
  view: TabDescriptor;
  chatTitle: string;
  tone: ReturnType<typeof halfTone>;
  index: number;
  dragging: TabChipProps["dragging"];
  drag: TabChipProps["drag"];
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const { mode, label } = viewTabLabel(view.path);
  const Icon = viewTabIcon(mode);
  return (
    <ContextMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <ContextMenuTrigger asChild>
            <TabsTrigger
              value={view.id}
              className={cn(halfVariants({ tone }), "max-w-none flex-[2_1_0%] px-2", "rounded-r-lg")}
              {...(tone === "focused" ? { [TAB_HALF_FOCUSED_ATTR]: "" } : {})}
              {...dragPropsSparingCloseControl(drag(index).handleProps)}
              onMouseDown={(event) => {
                if (event.button === 0) event.preventDefault();
              }}
              onClickCapture={drag(index).suppressDragClick}
              onClick={(event) => {
                if (!event.defaultPrevented) onActivate(view.id);
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  onClose(view.id);
                }
              }}
            >
              {Icon && <Icon aria-hidden className="size-3.5 shrink-0" />}
              <span className={cn("min-w-0 flex-1 truncate text-left", SPLIT_TITLE_HIDES)}>{label}</span>
            </TabsTrigger>
          </ContextMenuTrigger>
        </TooltipTrigger>
        {dragging === "none" && (
          <TooltipContent side="bottom" className="flex max-w-80 flex-col items-start gap-0.5">
            <span className="max-w-full truncate">{label}</span>
            <span className="flex w-full max-w-full justify-start gap-1">
              <span className="shrink-0 opacity-60">Chat:</span>
              <span className="truncate">{chatTitle}</span>
            </span>
          </TooltipContent>
        )}
      </Tooltip>
      <ContextMenuContent className="w-56">
        <ContextMenuItem onSelect={() => onClose(view.id)}>
          <XIcon />
          Close {label}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Rendered only while the tooltip is asked for, so the strip does not subscribe every tab to every list. */
function TabTooltip({ tab, title }: { tab: TabDescriptor; title: string }) {
  return (
    <TooltipContent side="bottom" className="flex max-w-80 flex-col items-start gap-0.5">
      <TabTooltipRows tab={tab} title={title} />
    </TooltipContent>
  );
}

function TabTooltipRows({ tab, title }: { tab: TabDescriptor; title: string }) {
  const tasks = useTaskStore((state) => state.tasks);
  const projects = useProjectStore((state) => state.projects);
  const rows = tabTooltipRows(tab, tasks, projects);
  if (rows.length === 0) return <span className="max-w-full truncate">{title}</span>;
  return rows.map((row) => (
    <span key={row.label} className="flex w-full max-w-full justify-start gap-1">
      <span className="shrink-0 opacity-60">{row.label}:</span>
      <span className="truncate">{row.value}</span>
    </span>
  ));
}
