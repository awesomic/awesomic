import type { ReactElement, ReactNode } from "react";

export function ProviderSubscriptionSteps({
  ariaLabel,
  steps,
}: {
  ariaLabel: string;
  steps: ReadonlyArray<{ title: string; description: ReactNode }>;
}): ReactElement {
  return (
    <ol aria-label={ariaLabel} className="space-y-3">
      {steps.map((step, index) => (
        <li key={step.title} className="grid grid-cols-[1.5rem_1fr] gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-6 items-center justify-center rounded-full bg-foreground text-xs font-semibold text-background"
          >
            {index + 1}
          </span>
          <div className="min-w-0">
            <p className="text-sm font-medium leading-6 text-foreground">{step.title}</p>
            <div className="text-sm leading-5 text-muted-foreground">{step.description}</div>
          </div>
        </li>
      ))}
    </ol>
  );
}
