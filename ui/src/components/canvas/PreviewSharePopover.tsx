import { Link as LinkIcon } from "lucide-react";
import { type ReactElement, useCallback } from "react";
import type { Project } from "@/api/projects";
import type { TeamMember } from "@/api/teams";
import { ProjectSharePanel } from "@/components/project/ProjectSharePanel";
import { copyWithToast } from "@/components/shared/copy-toast";
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui";

interface PreviewSharePopoverProps {
  /** Null for tasks without an explicit project (team inbox). */
  project: Project | null;
  teamName: string | null;
  teamMembers: TeamMember[];
  busy?: boolean;
  sessionId: string | null;
  filePath: string | null;
  /** Chatless preview link (/share/agent/:id/preview). */
  shareUrl: string | null;
  onChangeVisibility: (visibility: "private" | "team") => void;
  onChangeDefaultAccess: (access: "view" | "edit") => void;
  onAddCollaborator: (userId: string, role: "editor" | "viewer") => void;
  onUpdateCollaborator: (userId: string, role: "editor" | "viewer") => void;
  onDeleteCollaborator: (userId: string) => void;
  onOpen?: () => void;
}

export function PreviewSharePopover({
  project,
  teamName,
  teamMembers,
  busy,
  sessionId,
  filePath,
  shareUrl,
  onChangeVisibility,
  onChangeDefaultAccess,
  onAddCollaborator,
  onUpdateCollaborator,
  onDeleteCollaborator,
  onOpen,
}: PreviewSharePopoverProps): ReactElement {
  const disabled = !sessionId || !filePath || !shareUrl;

  const copyLink = useCallback(() => {
    if (!shareUrl) return;
    void copyWithToast(shareUrl, "Preview link copied");
  }, [shareUrl]);

  return (
    <Popover onOpenChange={(open) => open && onOpen?.()}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Share preview"
              disabled={disabled}
              className="size-7! text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            >
              <LinkIcon className="size-3.5" />
            </Button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent>Share preview</TooltipContent>
      </Tooltip>
      <PopoverContent align="end" className="w-96">
        <ProjectSharePanel
          mode="preview"
          project={project ? { ...project } : null}
          teamName={teamName}
          teamMembers={teamMembers}
          shareUrl={shareUrl ?? ""}
          busy={busy ?? false}
          sessionId={sessionId}
          filePath={filePath}
          onCopyLink={copyLink}
          onChangeVisibility={onChangeVisibility}
          onChangeDefaultAccess={onChangeDefaultAccess}
          onAddCollaborator={onAddCollaborator}
          onUpdateCollaborator={onUpdateCollaborator}
          onDeleteCollaborator={onDeleteCollaborator}
        />
      </PopoverContent>
    </Popover>
  );
}
