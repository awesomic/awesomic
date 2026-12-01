import type { ReactElement } from "react";
// Relative imports on purpose: other test files register `@/` alias mocks for
// these modules and bun module mocks persist across files (AGENTS.md § Conditional gotchas).
import { Switch, Tooltip, TooltipContent, TooltipTrigger } from "../ui";

/**
 * A switch that is visibly disabled, with an explanation, instead of silently
 * snapping back when the change would be rejected.
 *
 * Extracted from `ModelAvailabilitySection` when the team model allowlist
 * needed the same behaviour: both settings have a "last one on" floor, and two
 * copies would be two chances for one of them to start snapping back quietly.
 * The reason differs, so the text is a prop — flipping the last model off must
 * never look like a dead control in either.
 */
export function GuardedSwitch({
  ariaLabel,
  checked,
  guarded,
  tooltip,
  disabled = false,
  onCheckedChange,
}: {
  ariaLabel: string;
  checked: boolean;
  guarded: boolean;
  tooltip: string;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}): ReactElement {
  const control = (
    <Switch aria-label={ariaLabel} checked={checked} disabled={disabled || guarded} onCheckedChange={onCheckedChange} />
  );
  if (!guarded) return control;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">{control}</span>
      </TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
