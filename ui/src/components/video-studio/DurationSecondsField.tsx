import type { ComponentProps } from "react";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui";
import { cn } from "@/lib/utils";

export interface DurationSecondsFieldProps extends Omit<ComponentProps<"input">, "type"> {
  /** Overrides the group box, not the input — the unit addon lives on the group. */
  className?: string;
}

/**
 * The seconds field both duration controls in Video Studio render: the setup
 * screen's custom duration and the inspector's clip duration. The unit is an
 * addon rather than part of the value, so the control stays a real number input
 * (arrow keys, `valueAsNumber`, min/max) while reading as "8 sec".
 *
 * `w-24` sizes it for three digits plus the unit, not for its container.
 */
export function DurationSecondsField({ className, ...props }: DurationSecondsFieldProps) {
  return (
    <InputGroup className={cn("w-24 shrink-0", className)}>
      <InputGroupInput type="number" inputMode="numeric" className="no-native-spinner tabular-nums" {...props} />
      <InputGroupAddon align="inline-end">sec</InputGroupAddon>
    </InputGroup>
  );
}
