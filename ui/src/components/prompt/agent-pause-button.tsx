import { cva } from "class-variance-authority";
import { Loader2, Square } from "lucide-react";
import type { ReactElement } from "react";
import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ROUND_COMPOSER_ACTION_CLASS } from "./composer-mobile/round-composer-action";

// Round beside Send in Maia's desktop chat composer, whose actions are round, and in the assigned-task composer
// on a phone; Mira's unlayered radius and Maia's composer icon width need the `!`. In the phone composer's one row it takes the 44px circle the row's
// other actions take, and the soft fill they have, so Send stays the row's one dark action.
const pauseButtonVariants = cva("", {
  variants: {
    shape: {
      square: "h-7 min-h-7 w-7 min-w-7",
      round: "size-9! min-h-9 min-w-9 rounded-full!",
      row: cn(ROUND_COMPOSER_ACTION_CLASS, "rounded-full!"),
    },
  },
});

/** The control that pauses a running agent turn, beside a composer's Send. */
export function AgentPauseButton({
  onStop,
  pausing,
  disabled,
  shape,
}: {
  onStop: () => void;
  pausing: boolean;
  disabled: boolean;
  shape: "square" | "round" | "row";
}): ReactElement {
  const label = pausing ? "Pausing agent" : "Pause agent";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          size="icon-sm"
          variant={shape === "row" ? "secondary" : "default"}
          onClick={onStop}
          disabled={disabled || pausing}
          aria-label={label}
          className={pauseButtonVariants({ shape })}
        >
          {pausing ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3.5" />}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
