import { cva } from "class-variance-authority";
import { LayoutGrid, PenLine, X } from "lucide-react";
import { type PointerEvent, useCallback, useRef, useState } from "react";
import type { WelcomeOutcome } from "@/components/onboarding/use-new-task-welcome";
import {
  Button,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui";
import { WELCOME_SLIDES } from "@/lib/onboarding/welcome-slides";
import { resolveStoryTap, type StoryTap, stepStory } from "@/lib/onboarding/welcome-stories";
import { WelcomeSlideBody } from "../new-task-onboarding-body";
import { focusStoryContainer } from "../new-task-onboarding-focus";
import { WelcomeSlideVisual } from "../new-task-onboarding-visuals";
import { MobileScaledMedia } from "./MobileScaledMedia";

interface MobileWelcomeStoriesProps {
  open: boolean;
  onFinish: (outcome: WelcomeOutcome) => void;
}

interface Press {
  x: number;
  y: number;
}

const COUNT = WELCOME_SLIDES.length;

const storyBar = cva("h-0.5 flex-1 rounded-full", {
  variants: { seen: { true: "bg-muted-foreground", false: "bg-foreground/15" } },
});

function StoryBars({ index }: { index: number }) {
  return (
    <div
      className="flex flex-1 items-center gap-1"
      role="progressbar"
      aria-label={`Story ${index + 1} of ${COUNT}`}
      aria-valuemin={1}
      aria-valuemax={COUNT}
      aria-valuenow={index + 1}
    >
      {WELCOME_SLIDES.map((item, itemIndex) => (
        <span key={item.id} className={storyBar({ seen: itemIndex <= index })} />
      ))}
    </div>
  );
}

export function MobileWelcomeStories({ open, onFinish }: MobileWelcomeStoriesProps) {
  const [index, setIndex] = useState(0);
  const press = useRef<Press | null>(null);
  const slide = WELCOME_SLIDES[index] ?? WELCOME_SLIDES[0];
  const isLast = index === COUNT - 1;

  const go = useCallback((tap: StoryTap) => setIndex((current) => stepStory(current, COUNT, tap)), []);

  const startPress = (event: PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button,a")) return;
    press.current = { x: event.clientX, y: event.clientY };
  };
  const endPress = (event: PointerEvent<HTMLDivElement>) => {
    const started = press.current;
    press.current = null;
    if (!started) return;
    const rect = event.currentTarget.getBoundingClientRect();
    go(
      resolveStoryTap({
        x: event.clientX - rect.left,
        width: rect.width,
        movedPx: Math.hypot(event.clientX - started.x, event.clientY - started.y),
      }),
    );
  };
  const cancelPress = () => {
    press.current = null;
  };

  if (!slide) return null;

  return (
    <Drawer open={open} onOpenChange={(nextOpen) => !nextOpen && onFinish("skip")}>
      <DrawerContent
        onOpenAutoFocus={focusStoryContainer}
        data-onboarding="welcome"
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") go("next");
          if (event.key === "ArrowLeft") go("back");
        }}
        // Full screen, so it clears the side safe areas itself: held sideways, the
        // Dynamic Island covers the heading on one side and Close and Next land in
        // the unsafe strip on the other. The insets are 0 on an upright phone.
        className="top-0 mt-0! h-auto! max-h-none! p-0! pr-[var(--app-inset-right)]! pl-[var(--app-inset-left)]! outline-none before:inset-0! before:rounded-none! before:border-0! [&>[data-slot=drawer-handle]]:hidden!"
      >
        <DrawerHeader
          aria-live="polite"
          onPointerDown={startPress}
          onPointerUp={endPress}
          onPointerCancel={cancelPress}
          onContextMenu={(event) => event.preventDefault()}
          className="min-h-0 flex-1 gap-0! p-0! text-left! select-none [-webkit-touch-callout:none]"
        >
          <div className="flex items-center gap-3 px-4 pt-[calc(var(--app-inset-top)+0.75rem)] pb-3">
            <StoryBars index={index} />
            <DrawerClose asChild>
              <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" className="-mr-2 size-11">
                <X />
              </Button>
            </DrawerClose>
          </div>
          <div className="flex min-h-0 w-full shrink flex-col px-4">
            <MobileScaledMedia>
              <WelcomeSlideVisual key={slide.id} id={slide.id} stories />
            </MobileScaledMedia>
          </div>
          <div className="mt-auto flex shrink-0 flex-col gap-2 px-5 pt-5">
            <DrawerTitle className="text-2xl! leading-tight font-semibold">{slide.title}</DrawerTitle>
            <DrawerDescription className="text-base/relaxed!">
              <WelcomeSlideBody slide={slide} onFinish={onFinish} />
            </DrawerDescription>
          </div>
        </DrawerHeader>
        <DrawerFooter className="flex-row gap-2 px-4 pt-4 pb-[calc(var(--app-inset-bottom)+1rem)] *:min-h-11 *:flex-1">
          {isLast ? (
            <>
              <Button type="button" variant="outline" onClick={() => onFinish("explore")}>
                Explore examples
                <LayoutGrid data-icon="inline-end" />
              </Button>
              <Button type="button" onClick={() => onFinish("write")}>
                Write a prompt
                <PenLine data-icon="inline-end" />
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={() => onFinish("skip")} className="text-muted-foreground">
                Skip
              </Button>
              <Button type="button" onClick={() => go("next")}>
                Next
              </Button>
            </>
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}
