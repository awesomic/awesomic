import { cva } from "class-variance-authority";
import type { ReactElement } from "react";
import type { NextStep } from "../../../api/turn-result";
import { Button } from "../../ui";

/**
 * A next step is a small outline button, the same size as Open preview and Publish but quieter: muted text,
 * so the two main actions stay the loudest thing on the card. `new_direction` is dashed: it makes a second
 * version instead of building on this one.
 */
const nextChip = cva("text-muted-foreground hover:text-foreground", {
  variants: {
    kind: {
      keep_going: "",
      new_direction: "border-dashed",
    },
  },
  defaultVariants: { kind: "keep_going" },
});

interface ResultNextChipsProps {
  steps: readonly NextStep[];
  /** A pick fills the message box; the user adds details and sends. */
  onPick: (step: NextStep) => void;
}

/** What the user could ask for next, under the newest result card. */
export function ResultNextChips({ steps, onPick }: ResultNextChipsProps): ReactElement {
  return (
    <ul aria-label="Next steps" className="m-0 flex list-none flex-wrap gap-1.5 p-0">
      {steps.map((step) => (
        <li key={step.text}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={nextChip({ kind: step.kind })}
            onClick={() => onPick(step)}
          >
            {step.text}
          </Button>
        </li>
      ))}
    </ul>
  );
}
