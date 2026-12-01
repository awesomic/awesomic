import { cva } from "class-variance-authority";
import { ArrowLeft, ArrowRight, LayoutGrid, PenLine } from "lucide-react";
import { useEffect, useState } from "react";
import type { WelcomeOutcome } from "@/components/onboarding/use-new-task-welcome";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useIsMobile,
} from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { WELCOME_SLIDES } from "@/lib/onboarding/welcome-slides";
import { WelcomeSlideBody } from "./new-task-onboarding-body";
import { focusStoryContainer } from "./new-task-onboarding-focus";
import { ScaledWelcomeStage } from "./new-task-onboarding-stage";
import { useRoomyTouch, welcomeSurface } from "./new-task-onboarding-surface";
import { WelcomeSlideVisual } from "./new-task-onboarding-visuals";
import { MobileWelcomeStories } from "./welcome-mobile/MobileWelcomeStories";

interface NewTaskOnboardingProps {
  open: boolean;
  onFinish: (outcome: WelcomeOutcome) => void;
}

const progressFill = cva(
  "block h-full rounded-full bg-muted-foreground transition-transform duration-300 motion-reduce:transition-none",
  { variants: { seen: { true: "translate-x-0", false: "-translate-x-full" } } },
);

function WelcomeProgress({ index, className }: { index: number; className?: string }) {
  return (
    <div
      className={cn("flex items-center gap-1.5", className)}
      role="progressbar"
      aria-label={`Story ${index + 1} of ${WELCOME_SLIDES.length}`}
      aria-valuemin={1}
      aria-valuemax={WELCOME_SLIDES.length}
      aria-valuenow={index + 1}
    >
      {WELCOME_SLIDES.map((item, itemIndex) => (
        <span key={item.id} className="h-1 flex-1 overflow-hidden rounded-full bg-muted">
          <span className={progressFill({ seen: itemIndex <= index })} />
        </span>
      ))}
    </div>
  );
}

// On a touch tablet the footer actions take a finger-sized 40px; a mouse keeps Mira's desktop size.
const ACTION_CLASS = "pointer-coarse:h-10! pointer-coarse:px-4! pointer-coarse:text-sm!";

function DesktopWelcome({ onFinish, roomy }: { onFinish: NewTaskOnboardingProps["onFinish"]; roomy: boolean }) {
  const [index, setIndex] = useState(0);
  const slide = WELCOME_SLIDES[index] ?? WELCOME_SLIDES[0];
  const isFirst = index === 0;
  const isLast = index === WELCOME_SLIDES.length - 1;
  if (!slide) return null;

  return (
    <>
      <WelcomeProgress index={index} />
      <div className="mb-1 min-h-0 min-w-0">
        {roomy ? (
          <ScaledWelcomeStage>
            <WelcomeSlideVisual key={slide.id} id={slide.id} />
          </ScaledWelcomeStage>
        ) : (
          <WelcomeSlideVisual key={slide.id} id={slide.id} />
        )}
      </div>
      <DialogHeader aria-live="polite" className="pointer-coarse:gap-1.5!">
        <DialogTitle className="pointer-coarse:text-lg!">{slide.title}</DialogTitle>
        <DialogDescription className="pointer-coarse:text-sm/relaxed!">
          <WelcomeSlideBody slide={slide} onFinish={onFinish} />
        </DialogDescription>
      </DialogHeader>
      <DialogFooter className="sm:items-center sm:justify-between">
        <Button
          type="button"
          variant="ghost"
          onClick={() => onFinish("skip")}
          className={cn("text-muted-foreground", ACTION_CLASS)}
        >
          Skip
        </Button>
        <div className="flex items-center gap-2">
          {isLast ? (
            <>
              <Button type="button" variant="outline" onClick={() => onFinish("explore")} className={ACTION_CLASS}>
                Explore examples
                <LayoutGrid data-icon="inline-end" />
              </Button>
              <Button type="button" onClick={() => onFinish("write")} className={ACTION_CLASS}>
                Write a prompt
                <PenLine data-icon="inline-end" />
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => setIndex((current) => Math.max(0, current - 1))}
                disabled={isFirst}
                aria-hidden={isFirst}
                className={cn(ACTION_CLASS, isFirst && "invisible")}
              >
                <ArrowLeft />
                Back
              </Button>
              <Button type="button" onClick={() => setIndex((current) => current + 1)} className={ACTION_CLASS}>
                Next
                <ArrowRight />
              </Button>
            </>
          )}
        </div>
      </DialogFooter>
    </>
  );
}

export function NewTaskOnboarding({ open, onFinish }: NewTaskOnboardingProps) {
  const isMobile = useIsMobile();
  const roomyTouch = useRoomyTouch();
  const [renderKey, setRenderKey] = useState(0);

  useEffect(() => {
    if (open) setRenderKey((current) => current + 1);
  }, [open]);

  if (welcomeSurface({ phoneShell: isMobile, roomyTouch }) === "stories") {
    return <MobileWelcomeStories key={renderKey} open={open} onFinish={onFinish} />;
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onFinish("skip")}>
      <DialogContent
        onOpenAutoFocus={focusStoryContainer}
        data-onboarding="welcome"
        showCloseButton={false}
        className="h-135 grid-rows-[auto_minmax(0,1fr)_auto_auto] sm:max-w-117! pointer-coarse:h-172 pointer-coarse:gap-5! pointer-coarse:p-5! pointer-coarse:sm:max-w-152!"
      >
        <DesktopWelcome key={renderKey} onFinish={onFinish} roomy={roomyTouch} />
      </DialogContent>
    </Dialog>
  );
}
