import type { ReactElement } from "react";

export function AgentModeEmpty({ title, hint }: { title: string; hint?: string }): ReactElement {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 text-center text-muted-foreground">
      <div className="font-medium text-foreground">{title}</div>
      {hint && <div className="text-xs">{hint}</div>}
    </div>
  );
}
