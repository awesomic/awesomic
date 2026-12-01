import { cva } from "class-variance-authority";
import { Loader2, Square } from "lucide-react";
import type { ReactElement } from "react";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";

// Round beside Send: on a phone, and in Maia's desktop chat composer, whose actions are round; Mira's unlayered
// radius and Maia's composer icon width need the `!`.
const pauseButtonVariants = cva("", {
  variants: { round: { true: "size-9! min-h-9 min-w-9 rounded-full!", false: "h-7 min-h-7 w-7 min-w-7" } },
});

/** The control that pauses a running agent turn, beside a composer's Send. */
export function AgentPauseButton({
  onStop,
  pausing,
  disabled,
  round,
}: {
  onStop: () => void;
  pausing: boolean;
  disabled: boolean;
  round: boolean;
}): ReactElement {
  const label = pausing ? "Pausing agent" : "Pause agent";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          onClick={onStop}
          disabled={disabled || pausing}
          aria-label={label}
          className={pauseButtonVariants({ round })}
        >
          {pausing ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3.5" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
