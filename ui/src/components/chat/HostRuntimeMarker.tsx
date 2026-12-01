import { Monitor } from "lucide-react";
import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import type { RuntimeBackendKind } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { instanceUiDefaults } from "../../lib/instance-ui-defaults";
import { useTaskConversationStore } from "../../stores/task-conversation-store";

const HOST_RUNTIME_LABEL = `Runs on ${instanceUiDefaults.hostRuntimeName}`;

/** The runtime the chat's latest recorded turn ran on, or null when none is recorded. */
export function latestTurnRuntime(items: readonly TaskConversationItem[] | undefined): RuntimeBackendKind | null {
  if (!items) return null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.type === "lifecycle" && item.runtimeBackend) return item.runtimeBackend;
  }
  return null;
}

/** The marker itself: shown only for a host turn, never for a cloud or project server. */
export function HostRuntimeIcon({ runtime }: { runtime: RuntimeBackendKind | null }): ReactElement | null {
  if (runtime !== "host") return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          data-testid="host-runtime-marker"
          role="img"
          aria-label={HOST_RUNTIME_LABEL}
          className="inline-flex shrink-0 items-center text-muted-foreground"
        >
          <Monitor aria-hidden="true" className="size-3.5" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{HOST_RUNTIME_LABEL}</TooltipContent>
    </Tooltip>
  );
}

/** Beside the chat title: the chat's agents run on the host (its latest turn ran there). */
export function HostRuntimeMarker({ taskId }: { taskId: string }): ReactElement | null {
  const runtime = useTaskConversationStore((state) => latestTurnRuntime(state.tasks[taskId]?.items));
  return <HostRuntimeIcon runtime={runtime} />;
}
