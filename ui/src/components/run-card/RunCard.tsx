import { CheckCircle2, CircleAlert, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui";
import type { RunSummary } from "../../api/chat-v1-types";
import { agentDisplayLabel } from "../../lib/agent-display-label";
import type { AgentProvider } from "../../lib/agent-models";
import { ChatProviderLogo } from "../project/chat-status-marker";
import { cn } from "../ui/cn";
import { runCardDetail, runElapsed } from "./run-card-model";
/** A summary-only card: opening is its single action, never a session subscription. */
export function RunCard({ run, onOpen }: { run: RunSummary; onOpen: () => void; projectId?: string | undefined }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (run.status !== "working") return;
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, [run.status]);
  const Icon = run.status === "working" ? LoaderCircle : run.status === "done" ? CheckCircle2 : CircleAlert;
  return (
    <Button
      type="button"
      variant="outline"
      onClick={onOpen}
      className="h-auto! min-h-11 w-full cursor-pointer items-start justify-start gap-3 rounded-lg! bg-card p-3! text-left text-sm font-normal whitespace-normal hover:bg-muted active:scale-100!"
      aria-label={`Open ${agentDisplayLabel(run.agent)} thread · ${runCardDetail(run)} · ${run.steps} steps`}
      data-run-status={run.status}
    >
      <ChatProviderLogo
        provider={run.agent.provider as AgentProvider}
        running={false}
        unread={false}
        className="mt-0.5"
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-2">
          <strong className="font-medium">{agentDisplayLabel(run.agent)}</strong>
          <span className="text-xs text-muted-foreground">
            {runElapsed(run, now)} · {run.steps} steps
          </span>
        </span>
        <span
          className={cn(
            "mt-1 flex items-center gap-1 text-xs text-muted-foreground",
            run.status === "needs_input" && run.forYou && "text-warning",
            run.status === "failed" && "text-destructive",
          )}
        >
          <Icon className={cn("size-3.5 shrink-0", run.status === "working" && "animate-spin")} aria-hidden="true" />
          {runCardDetail(run)}
        </span>
      </span>
      <span className="text-xs font-medium text-muted-foreground">Open</span>
    </Button>
  );
}
