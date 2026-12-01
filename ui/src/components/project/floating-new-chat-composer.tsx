import { type ReactNode, useRef } from "react";
import type { PackTask } from "@/components/project/pack-task";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import {
  MOBILE_NAV_COMPOSER_DOCKED_CLASS,
  PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
  useMobileComposerDock,
} from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { useIsMobile } from "@/components/ui";
import { cn } from "../ui/cn";
import { COMPOSER_ON_PHOTO_CLASS } from "./composer-photo-tone";
import { NewChatTypeCards } from "./NewChatTypeCards";

interface FloatingNewChatComposerProps {
  ariaLabel: string;
  title?: string;
  notice?: ReactNode;
  className?: string;
  composerClassName?: string;
  /** Glass and toolbar ink for a composer laid over the /new photo. */
  onPhoto?: boolean;
  checkBilling?: boolean;
  /** Keeps the composer in the page flow on a phone too, instead of docking it above the tab bar. */
  inline?: boolean;
  /** Mirrors the composer's Agent/Human mode to the page; the composer stays its owner. */
  onResponsibilityChange?: (value: TaskResponsibility) => void;
  onTalentAvailabilityChange?: (value: boolean) => void;
  /** The task type a Talent brief sent from here is pinned to; only /new sets one. */
  pinnedTaskTypeId?: string | null;
  /** A pack the person already paid for (Black Friday): Human sends its task instead of the talent create. */
  packTask?: PackTask | null;
}

/**
 * Keeps the full new-chat composer available above mobile page content while
 * preserving each page's existing in-flow desktop layout.
 */
export function FloatingNewChatComposer({
  ariaLabel,
  title,
  notice,
  className,
  composerClassName,
  onPhoto = false,
  checkBilling = true,
  inline = false,
  onResponsibilityChange,
  onTalentAvailabilityChange,
  pinnedTaskTypeId = null,
  packTask = null,
}: FloatingNewChatComposerProps) {
  const isMobile = useIsMobile();
  const dockRef = useRef<HTMLElement>(null);
  const { keyboardOpen } = useMobileComposerDock(isMobile && !inline, dockRef);
  return (
    <section
      ref={dockRef}
      aria-label={ariaLabel}
      data-mobile-floating-composer
      data-keyboard-open={keyboardOpen ? "" : undefined}
      className={cn(
        inline
          ? "w-full"
          : [
              "fixed right-[calc(var(--app-inset-right)+0.75rem)] left-[calc(var(--app-inset-left)+0.75rem)] z-40 animate-in fade-in slide-in-from-bottom-4 duration-300 ease-[var(--ease-out)] motion-reduce:animate-none phone-wide:mx-auto phone-wide:max-w-xl phone-landscape-wide:mx-auto phone-landscape-wide:max-w-2xl not-phone:static not-phone:w-full not-phone:animate-none",
              PHONE_COVER_LANDSCAPE_DOCK_GUTTER_CLASS,
              keyboardOpen ? "bottom-1.5" : MOBILE_NAV_COMPOSER_DOCKED_CLASS,
            ],
        className,
      )}
    >
      {title ? (
        <h2 className="sr-only mb-[11px] font-heading text-base font-semibold leading-7 text-foreground not-phone:not-sr-only">
          {title}
        </h2>
      ) : null}
      <div className="flex flex-col gap-2">
        {notice}
        <NewChatTypeCards
          mobileFloating={!inline}
          mobileInline={inline}
          checkBilling={checkBilling}
          {...(onResponsibilityChange ? { onResponsibilityChange } : {})}
          {...(onTalentAvailabilityChange ? { onTalentAvailabilityChange } : {})}
          pinnedTaskTypeId={pinnedTaskTypeId}
          packTask={packTask}
          className={cn(
            inline
              ? "border-input bg-input/20 shadow-none"
              : "border-border/80 bg-background shadow-xl not-phone:border-input not-phone:bg-input/20 not-phone:shadow-none",
            onPhoto && COMPOSER_ON_PHOTO_CLASS,
            composerClassName,
          )}
        />
      </div>
    </section>
  );
}
