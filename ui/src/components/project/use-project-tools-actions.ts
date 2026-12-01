import { type ComponentProps, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getMcpAvailability } from "@/api/mcp";
import type { ProjectToolsDrawer } from "@/components/agent-tools/ProjectToolsSheet";
import { buildAgentToolsPath } from "@/lib/agent-tools-routes";

interface ProjectToolsScope {
  projectId: string | null;
  taskId: string | null;
  /** Source path so the Apps page can render a contextual back-arrow. */
  from?: string;
}

export interface ProjectToolsActions {
  /** Warms the connected-apps count so Apps knows where to go on the first click. */
  prefetchToolCount: () => void;
  /** Apps is smart: a drawer when the scope has enabled apps, the Apps page when there is nothing to preview. */
  openApps: () => Promise<void>;
  /** The project's Settings on its Connected tab. */
  openConnected: () => void;
  /** Props for the one `ProjectToolsDrawer` the caller renders next to its menu. */
  drawerProps: ComponentProps<typeof ProjectToolsDrawer>;
}

/**
 * The project's Apps and Connected actions for the desktop header's More menu: Apps opens a drawer
 * when the scope has enabled apps and the Apps page when there is nothing to preview. The phone's
 * skills-and-apps menu (`agent-tools/ProjectCapabilitiesMenu`) still carries its own copy of this rule.
 */
export function useProjectToolsActions({ projectId, taskId, from }: ProjectToolsScope): ProjectToolsActions {
  const navigate = useNavigate();
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolCount, setToolCount] = useState<number | null>(null);

  const toolsHref = buildAgentToolsPath({ projectId, taskId, from: from ?? null });
  const navState = from ? { state: { from } } : undefined;

  const prefetchToolCount = () => {
    if (toolCount !== null) return;
    getMcpAvailability({ projectId, taskId })
      .then((result) => setToolCount(result.bindings.length))
      .catch(() => setToolCount(0));
  };

  const openApps = async () => {
    let count = toolCount;
    if (count === null) {
      try {
        count = (await getMcpAvailability({ projectId, taskId })).bindings.length;
        setToolCount(count);
      } catch {
        count = 0;
      }
    }
    if (count > 0) setToolsOpen(true);
    else navigate(toolsHref, navState);
  };

  const openConnected = () => {
    if (projectId) navigate(`/projects/${projectId}/settings?tab=connected`, navState);
  };

  return {
    prefetchToolCount,
    openApps,
    openConnected,
    drawerProps: {
      open: toolsOpen,
      onOpenChange: setToolsOpen,
      projectId,
      taskId,
      toolsHref,
      ...(from ? { from } : {}),
    },
  };
}
