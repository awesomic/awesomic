import { cva } from "class-variance-authority";
import { ChevronDown, type LucideIcon, Sparkles, UserRound } from "lucide-react";
import { useRef, useState } from "react";
import { ArrowDown01Icon, SparklesIcon, UserIcon } from "@/components/maia/hugeicons";
import {
  composerSurfaceRect,
  PHONE_SE_CARD_CONTENT_CLASS,
} from "@/components/prompt/composer-mobile/mobile-composer-surface";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import type { TaskResponsibility } from "./responsibility-segmented-control";

const RESPONSIBILITY_OPTIONS: readonly {
  value: TaskResponsibility;
  label: string;
  description: string;
  /** The icon on Mira pages, and its Hugeicons twin on Maia ones (Recents). */
  icon: LucideIcon;
  maiaIcon: typeof SparklesIcon;
}[] = [
  {
    value: "agent",
    label: "Agent",
    description: "AI completes the task end to end",
    icon: Sparkles,
    maiaIcon: SparklesIcon,
  },
  { value: "human", label: "Human", description: "A vetted Talent does the work", icon: UserRound, maiaIcon: UserIcon },
];

// `icon`: the mode's icon alone, as on Explore's inline composer.
// `chip`: a soft filled pill naming the mode with a chevron, as on the phone's new-chat composer.
// One width for both labels, so switching mode never moves the row.
const triggerVariants = cva("shrink-0 font-normal", {
  variants: {
    look: {
      icon: "size-9 min-h-9 px-0",
      chip: "h-11 min-h-11 w-28 justify-center gap-1.5 rounded-full! px-3 text-sm",
    },
  },
});

/**
 * The settings card's surface: a 24px-round card with an 8px inset, as wide as the composer it opens
 * above; outside a phone composer surface (Explore's inline composer), 320px wide as before.
 */
const CARD_CLASS = "w-80 rounded-3xl! p-2";

/**
 * Who works on a new chat — Agent or Human — as one trigger and an anchored
 * menu that describes both, shared by the phone composers. Its rows are the settings card's:
 * an icon on a round tile, a 16px title over a 14px line.
 */
export function ComposerResponsibilityMenu({
  value,
  onChange,
  disabled,
  look,
}: {
  value: TaskResponsibility;
  onChange: (value: TaskResponsibility) => void;
  disabled: boolean;
  look: "icon" | "chip";
}) {
  const active = RESPONSIBILITY_OPTIONS.find((option) => option.value === value) ?? RESPONSIBILITY_OPTIONS[0];
  // A menu has no separate anchor, so it opens from the chip shifted to the composer's left edge and
  // takes the composer's width, measured as it opens.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [frame, setFrame] = useState<{ width: number; offset: number } | null>(null);
  const measureFrame = (open: boolean) => {
    const trigger = triggerRef.current;
    if (!open || !trigger) return;
    const surface = composerSurfaceRect(trigger);
    setFrame(surface ? { width: surface.width, offset: surface.left - trigger.getBoundingClientRect().left } : null);
  };
  return (
    <DropdownMenu onOpenChange={measureFrame}>
      <DropdownMenuTrigger ref={triggerRef} asChild disabled={disabled}>
        <Button
          type="button"
          variant={look === "chip" ? "secondary" : "outline"}
          size="sm"
          // Names the mode too: the chip's visible label must be part of its name for voice control.
          aria-label={`Who works on it: ${active?.label}`}
          title={active?.label}
          className={triggerVariants({ look })}
        >
          {active ? <ScopedIcon lucide={active.icon} hugeicons={active.maiaIcon} className="size-4" /> : null}
          {look === "chip" && active ? (
            <>
              <span className="text-foreground">{active.label}</span>
              <ScopedIcon lucide={ChevronDown} hugeicons={ArrowDown01Icon} className="size-3.5 text-muted-foreground" />
            </>
          ) : null}
        </Button>
      </DropdownMenuTrigger>
      {/* The settings card's surface; the active mode is a filled pill row on a dark tile, so it needs no check mark. */}
      <DropdownMenuContent
        align="start"
        alignOffset={frame?.offset ?? 0}
        {...(frame ? { style: { width: frame.width } } : {})}
        collisionPadding={12}
        sideOffset={10}
        // iOS slides the composer down as the keyboard closes without a resize event, so the card
        // re-measures its anchor every frame instead of staying where the composer was.
        updatePositionStrategy="always"
        className={CARD_CLASS}
      >
        <div className={cn("flex flex-col gap-1", PHONE_SE_CARD_CONTENT_CLASS)}>
          {RESPONSIBILITY_OPTIONS.map((option) => {
            const selected = option.value === value;
            return (
              <DropdownMenuItem
                key={option.value}
                // A choice of two, so screen readers announce which one is on.
                role="menuitemradio"
                aria-checked={selected}
                className={cn(
                  "min-h-15 gap-3 rounded-full! py-2 pr-4 pl-1.5 text-base focus:bg-transparent data-highlighted:bg-transparent",
                  selected && "bg-muted! focus:bg-muted",
                )}
                onSelect={() => onChange(option.value)}
              >
                <span
                  className={cn(
                    "flex size-9 shrink-0 items-center justify-center rounded-full",
                    selected ? "bg-foreground text-background" : "bg-muted text-foreground",
                  )}
                >
                  <ScopedIcon lucide={option.icon} hugeicons={option.maiaIcon} className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-base text-foreground">{option.label}</span>
                  <span className="truncate text-sm text-muted-foreground">{option.description}</span>
                </span>
              </DropdownMenuItem>
            );
          })}
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
