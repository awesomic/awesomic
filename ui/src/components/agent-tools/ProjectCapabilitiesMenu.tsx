import { BookOpen, Link2, Puzzle, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { getMcpAvailability } from "@/api/mcp";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { MOBILE_MENU_CONTENT_CLASS } from "@/components/ui/mobile-menu";
import { buildAgentToolsPath } from "@/lib/agent-tools-routes";
import { ProjectToolsDrawer } from "./ProjectToolsSheet";

interface ProjectCapabilitiesMenuProps {
  projectId: string | null;
  taskId: string | null;
  /** Source path so the Apps page can render a contextual back-arrow. */
  from?: string;
  /**
   * Opens Skills in place instead of leaving the page: Skills is a tab of the
   * project rail, so the project page hands over the switch itself.
   */
  onOpenSkills: () => void;
}

/**
 * The project page's top-bar entry point for Skills + Apps; a chat reaches them
 * from its own views and menu instead. Skills opens the project rail tab; Apps is
 * smart: if the scope has enabled apps we open the drawer for a quick look;
 * otherwise we go straight to the Apps page (nothing to preview).
 */
export function ProjectCapabilitiesMenu({ projectId, taskId, from, onOpenSkills }: ProjectCapabilitiesMenuProps) {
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

  const handleTools = async () => {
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

  const trigger = (
    <Button variant="ghost" size="icon" aria-label="Skills and apps">
      <SlidersHorizontal className="size-4" />
    </Button>
  );

  return (
    <>
      <DropdownMenu modal={false} onOpenChange={(open) => open && prefetchToolCount()}>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={cn("min-w-44", MOBILE_MENU_CONTENT_CLASS)}>
          <DropdownMenuItem onSelect={onOpenSkills}>
            <BookOpen className="size-4" />
            Skills
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void handleTools()}>
            <Puzzle className="size-4" />
            Apps
          </DropdownMenuItem>
          {projectId ? (
            <DropdownMenuItem onSelect={() => navigate(`/projects/${projectId}/settings?tab=connected`, navState)}>
              <Link2 className="size-4" />
              Connected
            </DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <ProjectToolsDrawer
        open={toolsOpen}
        onOpenChange={setToolsOpen}
        projectId={projectId}
        taskId={taskId}
        toolsHref={toolsHref}
        {...(from ? { from } : {})}
      />
    </>
  );
}
