import { type ReactElement, type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";
import { cn } from "@/components/ui/cn";
import { useScrollHideHeader } from "@/hooks/use-scroll-hide-header";

/**
 * How far the hidden bar has moved up: 0 while shown, minus its height while
 * hidden. A sticky row inside the transcript already sits below the scroller's
 * top padding (the bar's height), so it adds this to follow the bar up into
 * the freed space (AgentSessionRecoveryAlert).
 */
const CHAT_BAR_OFFSET_VAR = "--chat-bar-offset";

interface MobileChatHeaderBarProps {
  /** The chat's scroller: reading down it hides the bar, scrolling up shows it. */
  scrollRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/**
 * The phone chat's top bar, floating over the transcript so hiding it moves
 * nothing underneath. The transcript scrolls beneath it: the scroller gets a
 * top inset of the bar's measured height, so the first message starts below
 * the bar and the reader's position never jumps when it slides away.
 *
 * The bar slides up into its column, which clips it below the page's
 * safe-area padding, so it tucks under the status bar instead of over it.
 */
export function MobileChatHeaderBar({ scrollRef, children }: MobileChatHeaderBarProps): ReactElement {
  const barRef = useRef<HTMLDivElement>(null);
  const { hidden, headerHeight, reveal } = useScrollHideHeader({ scrollRef, headerRef: barRef });

  // Written onto the page's scroller directly so the transcript panel needs no
  // phone-only prop; the page must not style the scroller's top padding itself.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const inset = `${headerHeight}px`;
    scroller.style.paddingTop = inset;
    // A jump to a message (history, checkpoints) lands below the bar, not under it.
    scroller.style.scrollPaddingTop = inset;
    return () => {
      scroller.style.paddingTop = "";
      scroller.style.scrollPaddingTop = "";
    };
  }, [scrollRef, headerHeight]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    scroller.style.setProperty(CHAT_BAR_OFFSET_VAR, `${hidden ? -headerHeight : 0}px`);
    return () => {
      scroller.style.removeProperty(CHAT_BAR_OFFSET_VAR);
    };
  }, [scrollRef, headerHeight, hidden]);

  return (
    <div
      ref={barRef}
      data-chat-header-bar=""
      data-hidden={hidden ? "true" : "false"}
      // Focus in a hidden bar (keyboard, the rename field) brings it back.
      onFocusCapture={reveal}
      className={cn(
        "absolute inset-x-0 top-0 z-40 bg-background transition-transform duration-200 ease-out will-change-transform motion-reduce:transition-none",
        hidden && "-translate-y-full",
      )}
    >
      {children}
    </div>
  );
}
