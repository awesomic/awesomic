import { Share } from "lucide-react";
import { useEffect, useState } from "react";
import type { Project } from "@/api/projects";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { MobileActionDrawer } from "@/components/shell/nav-mobile/MobileActionDrawer";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";
import type { TaskNotificationFollowingController } from "@/hooks/use-task-notification-following";
import type { UseProjectWorkspaceResult } from "@/hooks/useProjectWorkspace";
import { ProjectSharePanel } from "./ProjectSharePanel";

type SharingWorkspace = Pick<
  UseProjectWorkspaceResult,
  | "collaborators"
  | "teamMembers"
  | "collaborationBusy"
  | "handleChangeVisibility"
  | "handleChangeDefaultAccess"
  | "handleAddCollaborator"
  | "handleUpdateCollaborator"
  | "handleDeleteCollaborator"
>;

interface AgentTaskSharingPopoverProps {
  taskNotification: TaskNotificationFollowingController;
  project: Project;
  teamName: string | null;
  shareUrl: string;
  workspace: SharingWorkspace;
  onCopyLink: () => void;
  onOpen: () => void;
  closeWhen: boolean;
  /** A desktop header controls the popover so its menu can open it too; it hangs from the Share button either way. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function AgentTaskSharingPopover({
  taskNotification,
  project,
  teamName,
  shareUrl,
  workspace,
  onCopyLink,
  onOpen,
  closeWhen,
  open: controlledOpen,
  onOpenChange,
}: AgentTaskSharingPopoverProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlledOpen ?? ownOpen;
  const setOpen = onOpenChange ?? setOwnOpen;
  const mobileViewport = useMobileViewport();
  useEffect(() => {
    if (closeWhen) setOpen(false);
  }, [closeWhen]);
  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) onOpen();
  };

  // Both headers show the glyph alone: a phone has no room, a desktop keeps its row quiet.
  const trigger = mobileViewport ? (
    <Button variant="ghost" size="icon" aria-label="Share">
      <Share />
    </Button>
  ) : (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Share"
      className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
    >
      <Share className="size-3.5" />
    </Button>
  );

  const panel = (
    <ProjectSharePanel
      mode="chat"
      project={{ ...project, collaborators: workspace.collaborators }}
      teamName={teamName}
      teamMembers={workspace.teamMembers}
      shareUrl={shareUrl}
      busy={workspace.collaborationBusy}
      taskNotification={taskNotification}
      onCopyLink={onCopyLink}
      onChangeVisibility={workspace.handleChangeVisibility}
      onChangeDefaultAccess={workspace.handleChangeDefaultAccess}
      onAddCollaborator={workspace.handleAddCollaborator}
      onUpdateCollaborator={workspace.handleUpdateCollaborator}
      onDeleteCollaborator={workspace.handleDeleteCollaborator}
    />
  );

  if (mobileViewport) {
    return (
      <MobileActionDrawer open={open} onOpenChange={handleOpenChange} title="Sharing" trigger={trigger}>
        <div className="px-2">{panel}</div>
      </MobileActionDrawer>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>People, access and link</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-96">
        {panel}
      </PopoverContent>
    </Popover>
  );
}
