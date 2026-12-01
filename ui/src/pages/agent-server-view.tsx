import type { AgentV2RouteMode } from "@/lib/agent-v2-route-state";
import { shouldRenderServerRuntimePanel } from "@/lib/rail-parity";
import { LazyServerRuntimePanel } from "./agent-v2-lazy-panels";

interface AgentServerViewProps {
  mode: AgentV2RouteMode;
  projectId: string | null | undefined;
  projectName: string | undefined;
  hasServer: boolean | null;
}

/**
 * The chat's Server panel: the project's own server, without the purchase
 * path. The view closes when the project's read confirms it has no server; a
 * read that failed keeps the panel open, so it can report the failure itself.
 * The rule that decides this is the one the split waits on, so the panel and
 * the split can never disagree about what the chat can show.
 */
export function AgentServerView({ mode, projectId, projectName, hasServer }: AgentServerViewProps) {
  if (!shouldRenderServerRuntimePanel(mode, projectId, hasServer)) return null;
  return <LazyServerRuntimePanel projectId={projectId} projectName={projectName ?? "this project"} purchases={false} />;
}
