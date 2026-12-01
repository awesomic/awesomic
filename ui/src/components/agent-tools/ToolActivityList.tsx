import { Activity } from "lucide-react";

export function ToolActivityList() {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-border bg-background px-6 py-16 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Activity className="size-5" aria-hidden />
      </span>
      <p className="text-sm text-muted-foreground">Studio doesn't record per-call activity for Apps yet.</p>
    </div>
  );
}
