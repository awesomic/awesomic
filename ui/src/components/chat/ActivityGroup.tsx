import { type ReactElement, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  type AgentActivitySummary,
  nextActivityGroupOpen,
  shouldFoldFinishedActivityGroup,
} from "../../lib/agent-transcript-groups";
import { ChevronDownIcon, ChevronRightIcon, ExclamationTriangleIcon } from "../icons";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui";
import { WORK_PREVIEW_DISCLOSURE_LABEL } from "./TurnWorkPreview";

interface PendingFold {
  scroller: HTMLElement;
  /** The group's bottom edge, relative to the scroller's top, while it was still open. */
  bottom: number;
}

function bottomInScroller(element: HTMLElement, scroller: HTMLElement): number {
  return element.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top;
}

/** The nearest ancestor that scrolls vertically: the chat transcript's scroller. */
function verticalScrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

export function ActivityGroup({
  summary,
  autoOpen,
  renderContent,
}: {
  summary: AgentActivitySummary;
  autoOpen: boolean;
  renderContent: () => ReactNode;
}): ReactElement {
  const [open, setOpen] = useState(autoOpen);
  const previousAutoOpenRef = useRef(autoOpen);
  const userToggledRef = useRef(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pendingFoldRef = useRef<PendingFold | null>(null);
  const ChevronIcon = open ? ChevronDownIcon : ChevronRightIcon;
  const tone = summary.hasPendingTool ? "text-foreground" : "text-muted-foreground";

  useEffect(() => {
    const wasAutoOpen = previousAutoOpenRef.current;
    previousAutoOpenRef.current = autoOpen;
    if (wasAutoOpen === autoOpen) return;
    setOpen((current) =>
      nextActivityGroupOpen({ open: current, userToggled: userToggledRef.current, wasAutoOpen, autoOpen }),
    );
  }, [autoOpen]);

  // A finished group left open folds once the reader has scrolled past it.
  useEffect(() => {
    const element = rootRef.current;
    if (!open || autoOpen || !element || typeof IntersectionObserver === "undefined") return;
    const scroller = verticalScrollParent(element);
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.rootBounds) return;
        const fold = shouldFoldFinishedActivityGroup({
          open: true,
          userToggled: userToggledRef.current,
          autoOpen: false,
          groupBottom: entry.boundingClientRect.bottom,
          viewTop: entry.rootBounds.top,
        });
        if (!fold) return;
        pendingFoldRef.current = scroller ? { scroller, bottom: bottomInScroller(element, scroller) } : null;
        setOpen(false);
      },
      { root: scroller },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [autoOpen, open]);

  // The fold happens above the view. Before the frame paints, move the view by
  // however far the group's bottom edge (and every row under it) rose: the full
  // folded height without native scroll anchoring (iOS 26 and older), nothing
  // where the browser already kept the rows in place. Nothing on screen moves.
  useLayoutEffect(() => {
    const fold = pendingFoldRef.current;
    pendingFoldRef.current = null;
    const element = rootRef.current;
    if (!fold || open || !element) return;
    const rose = fold.bottom - bottomInScroller(element, fold.scroller);
    if (rose !== 0) fold.scroller.scrollTop -= rose;
  }, [open]);

  const toggle = useCallback((next: boolean) => {
    userToggledRef.current = true;
    pendingFoldRef.current = null;
    setOpen(next);
  }, []);

  return (
    <Collapsible ref={rootRef} open={open} onOpenChange={toggle} className="text-studio-chat-ui">
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronIcon className="size-3.5 shrink-0" />
        <span className={["truncate text-studio-chat-title font-medium", tone].join(" ")}>
          {summary.hasPendingTool ? "Working on it" : WORK_PREVIEW_DISCLOSURE_LABEL}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{summary.label}</span>
        {summary.hasError ? (
          <ExclamationTriangleIcon className="ml-auto size-3.5 shrink-0 text-warning" />
        ) : summary.hasPendingTool ? (
          <span className="ml-auto size-1.5 shrink-0 rounded-full bg-running" aria-hidden="true" />
        ) : null}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-2 space-y-3">{open ? renderContent() : null}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
