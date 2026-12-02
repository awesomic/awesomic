import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { type FileShareVisibility, getFileShare, updateFileShare } from "@/api/cwd-files";
import type { Project, ProjectCollaborator } from "@/api/projects";
import type { TeamMember } from "@/api/teams";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
  Badge,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import type { TaskNotificationFollowingController } from "@/hooks/use-task-notification-following";
import { personLabel } from "@/lib/display-email";
import { TaskNotificationFollowControl } from "./TaskNotificationFollowControl";

type ShareMode = "chat" | "preview";
type VisibilityKey = "private" | "team" | "public";

interface ProjectSharePanelProps {
  mode: ShareMode;
  /** Null only in preview mode for tasks without an explicit project (team inbox). */
  project: Project | null;
  teamName: string | null;
  teamMembers: TeamMember[];
  /** Mode-appropriate link: chat → /projects/:id, preview → chatless /share/agent/:id/preview. */
  shareUrl: string;
  busy?: boolean;
  onCopyLink: () => void;
  onChangeVisibility: (visibility: "private" | "team") => void;
  onChangeDefaultAccess: (access: "view" | "edit") => void;
  onAddCollaborator: (userId: string, role: "editor" | "viewer") => void;
  onUpdateCollaborator: (userId: string, role: "editor" | "viewer") => void;
  onDeleteCollaborator: (userId: string) => void;
  /** Preview-only: identifies the file whose public visibility the toggle controls. */
  sessionId?: string | null;
  filePath?: string | null;
  taskNotification?: TaskNotificationFollowingController;
}

const ROLE_COPY: Record<ProjectCollaborator["role"], string> = {
  owner: "Owner",
  editor: "Can edit",
  viewer: "Can view",
};

const REASON_COPY: Record<ProjectCollaborator["accessReason"], string> = {
  owner: "Project owner",
  direct: "Direct access",
};

export function ProjectSharePanel({
  mode,
  project,
  teamName,
  teamMembers,
  shareUrl,
  busy,
  onCopyLink,
  onChangeVisibility,
  onChangeDefaultAccess,
  onAddCollaborator,
  onUpdateCollaborator,
  onDeleteCollaborator,
  sessionId,
  filePath,
  taskNotification,
}: ProjectSharePanelProps) {
  const isPreview = mode === "preview";
  const fileShare = useFileShareState(isPreview ? (sessionId ?? null) : null, isPreview ? (filePath ?? null) : null);
  const canManage = project ? project.currentUserRole === "owner" : true;

  // In preview the per-file `public` flag escalates above project access, so it
  // wins the toggle highlight; otherwise the project's own visibility selects.
  const isPublic = isPreview && fileShare.visibility === "public";
  const activeKey: VisibilityKey = isPublic ? "public" : (project?.visibility ?? "team");
  const toggleBusy = (busy ?? false) || fileShare.loading || fileShare.saving !== null;

  const selectVisibility = useCallback(
    (key: VisibilityKey) => {
      if (key === "public") {
        void fileShare.save("public");
        return;
      }
      if (project) onChangeVisibility(key);
      // Leaving public resets the file to `team` so access falls back to the
      // project model instead of de-escalating the file to owner-only.
      if (isPublic) void fileShare.save("team");
    },
    [fileShare, isPublic, onChangeVisibility, project],
  );

  return (
    <div className="flex flex-col gap-3">
      {project ? (
        <ProjectAccessHeader mode={mode} project={project} teamName={teamName} />
      ) : (
        <div>
          <p className="text-xs font-medium text-muted-foreground">Share preview</p>
          <h2 className="mt-0.5 cn-font-heading text-base font-semibold text-foreground">Anyone on your team</h2>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Teammates can open this preview. Use the link below or make it a public link for anyone.
          </p>
        </div>
      )}

      <VisibilityToggle
        mode={mode}
        hasProject={project !== null}
        activeKey={activeKey}
        saving={fileShare.saving}
        disabled={!canManage || toggleBusy}
        onSelect={selectVisibility}
      />

      {mode === "chat" && taskNotification ? (
        <TaskNotificationFollowControl key={taskNotification.taskId} controller={taskNotification} />
      ) : null}

      <div className="flex items-start justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2">
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">{isPreview ? "Preview link" : "Share link"}</p>
          <p className="mt-1 break-all font-mono text-xs leading-5 text-foreground">{shareUrl}</p>
        </div>
        <Button variant="secondary" size="sm" onClick={onCopyLink} className="shrink-0 whitespace-nowrap">
          Copy link
        </Button>
      </div>

      {project && (
        <ProjectAccessDetails
          project={project}
          teamName={teamName}
          teamMembers={teamMembers}
          busy={busy ?? false}
          canManage={canManage}
          onChangeDefaultAccess={onChangeDefaultAccess}
          onAddCollaborator={onAddCollaborator}
          onUpdateCollaborator={onUpdateCollaborator}
          onDeleteCollaborator={onDeleteCollaborator}
        />
      )}
    </div>
  );
}

function ProjectAccessHeader({
  mode,
  project,
  teamName,
}: {
  mode: ShareMode;
  project: Project;
  teamName: string | null;
}) {
  const noun = mode === "preview" ? "preview" : "project";
  return (
    <div className="flex items-start justify-between gap-3">
      <div>
        <p className="text-xs font-medium text-muted-foreground">
          {mode === "preview" ? "Share preview" : "Collaboration"}
        </p>
        <h2 className="mt-0.5 cn-font-heading text-base font-semibold text-foreground">General access</h2>
        <p className="mt-1 text-xs text-muted-foreground">Created by {project.createdByName ?? "Unknown"}</p>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">
          {project.visibility === "private"
            ? `Project owners, team owners, and directly added people can open this ${noun}.`
            : `Everyone on ${teamName ?? "your team"} can ${project.defaultAccess === "edit" ? "edit" : "view"} this ${noun}.`}
        </p>
      </div>
      <Badge variant={project.currentUserCanEdit ? "success" : "secondary"}>
        {project.currentUserCanEdit ? "You can edit" : "You can view"}
      </Badge>
    </div>
  );
}

function VisibilityToggle({
  mode,
  hasProject,
  activeKey,
  saving,
  disabled,
  onSelect,
}: {
  mode: ShareMode;
  hasProject: boolean;
  activeKey: VisibilityKey;
  saving: FileShareVisibility | null;
  disabled: boolean;
  onSelect: (key: VisibilityKey) => void;
}) {
  // chat: project visibility only. preview: adds the Public link option; a
  // project-less preview (team inbox) drops Private since there's no project to
  // restrict — only team-default vs public.
  const keys: VisibilityKey[] =
    mode === "chat" ? ["private", "team"] : hasProject ? ["private", "team", "public"] : ["team", "public"];
  const label: Record<VisibilityKey, string> = { private: "Private", team: "Team share", public: "Public link" };

  return (
    <div className={`grid gap-2 ${keys.length === 3 ? "grid-cols-3" : "grid-cols-2"}`}>
      {keys.map((key) => (
        <Button
          key={key}
          variant={activeKey === key ? "default" : "outline"}
          size="sm"
          disabled={disabled}
          onClick={() => onSelect(key)}
        >
          {saving === key ? "Saving" : label[key]}
        </Button>
      ))}
    </div>
  );
}

function ProjectAccessDetails({
  project,
  teamName,
  teamMembers,
  busy,
  canManage,
  onChangeDefaultAccess,
  onAddCollaborator,
  onUpdateCollaborator,
  onDeleteCollaborator,
}: {
  project: Project;
  teamName: string | null;
  teamMembers: TeamMember[];
  busy: boolean;
  canManage: boolean;
  onChangeDefaultAccess: (access: "view" | "edit") => void;
  onAddCollaborator: (userId: string, role: "editor" | "viewer") => void;
  onUpdateCollaborator: (userId: string, role: "editor" | "viewer") => void;
  onDeleteCollaborator: (userId: string) => void;
}) {
  const directCollaboratorIds = new Set(project.collaborators.map((person) => person.userId));
  const addableMembers = teamMembers.filter(
    (member) => !directCollaboratorIds.has(member.id) && member.id !== project.createdBy,
  );

  return (
    <>
      <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/40 px-3 py-2">
        <div>
          <p className="text-xs text-muted-foreground">Default capability</p>
          <p className="text-xs text-foreground">
            {project.visibility === "private" ? "Direct collaborators only" : `${teamName ?? "Team"} default`}
          </p>
        </div>
        <Select
          value={project.defaultAccess}
          onValueChange={(value) => onChangeDefaultAccess(value as "view" | "edit")}
          disabled={!canManage || busy || project.visibility === "private"}
        >
          <SelectTrigger size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="edit">Can edit</SelectItem>
            <SelectItem value="view">Can view</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className="rounded-md border border-border bg-muted/40 p-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-xs text-muted-foreground">People with access</p>
            <p className="mt-0.5 text-xs text-muted-foreground">Direct shares and ownership overrides.</p>
          </div>
          <Badge variant="secondary">{project.collaborators.length} direct</Badge>
        </div>

        <div className="mt-3 flex max-h-64 flex-col gap-2 overflow-y-auto">
          {project.collaborators.map((person) => {
            const label = personLabel(person, "Teammate");
            const isOwner = person.role === "owner";
            return (
              <div
                key={person.userId}
                className="flex items-center gap-3 rounded-md border border-border bg-background px-3 py-2"
              >
                <Avatar className="size-9">
                  {person.avatarUrl && <AvatarImage src={person.avatarUrl} alt="" />}
                  <AvatarFallback className="text-xs font-semibold text-foreground">
                    {initialsFor(label)}
                  </AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-foreground">{label}</p>
                  <p className="truncate text-xs text-muted-foreground">{REASON_COPY[person.accessReason]}</p>
                </div>
                {canManage && !isOwner ? (
                  <Select
                    value={person.role}
                    disabled={busy}
                    onValueChange={(value) => onUpdateCollaborator(person.userId, value as "editor" | "viewer")}
                  >
                    <SelectTrigger size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="editor">Can edit</SelectItem>
                      <SelectItem value="viewer">Can view</SelectItem>
                    </SelectContent>
                  </Select>
                ) : (
                  <span className="text-xs text-muted-foreground">{ROLE_COPY[person.role]}</span>
                )}
                {canManage && !isOwner && (
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => onDeleteCollaborator(person.userId)}>
                    Remove
                  </Button>
                )}
              </div>
            );
          })}
          {project.collaborators.length === 0 && (
            <div className="rounded-md border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
              No direct collaborators yet.
            </div>
          )}
        </div>

        <div className="mt-3 flex items-center gap-2">
          <Select
            value=""
            disabled={!canManage || busy || addableMembers.length === 0}
            onValueChange={(userId) => {
              if (userId) onAddCollaborator(userId, "editor");
            }}
          >
            <SelectTrigger size="sm" className="min-w-0 flex-1" aria-label="Add teammate">
              <SelectValue placeholder="Add teammate…" />
            </SelectTrigger>
            <SelectContent
              position="popper"
              align="start"
              className="max-h-[min(16rem,var(--radix-select-content-available-height))] w-72 max-w-(--radix-select-content-available-width)"
            >
              {addableMembers.map((member) => {
                const label = personLabel(member, "Teammate");
                return (
                  <SelectItem key={member.id} value={member.id} textValue={label}>
                    <span className="flex min-w-0 items-center gap-2">
                      <Avatar className="size-6 shrink-0" aria-hidden="true">
                        {member.avatarUrl && <AvatarImage src={member.avatarUrl} alt="" />}
                        <AvatarFallback className="text-xs font-semibold">{initialsFor(label)}</AvatarFallback>
                      </Avatar>
                      <span className="min-w-0 whitespace-normal break-words">{label}</span>
                    </span>
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
          <span className="text-xs text-muted-foreground">
            {addableMembers.length === 0 ? "Everyone direct already" : "Adds as editor"}
          </span>
        </div>
      </div>
    </>
  );
}

interface FileShareState {
  visibility: FileShareVisibility;
  loading: boolean;
  saving: FileShareVisibility | null;
  save: (next: FileShareVisibility) => Promise<void>;
}

function useFileShareState(sessionId: string | null, filePath: string | null): FileShareState {
  const [visibility, setVisibility] = useState<FileShareVisibility>("team");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState<FileShareVisibility | null>(null);

  useEffect(() => {
    if (!sessionId || !filePath) {
      setVisibility("team");
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getFileShare(sessionId, filePath)
      .then((share) => {
        if (!cancelled) setVisibility(share.visibility);
      })
      .catch(() => {
        if (!cancelled) setVisibility("team");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, sessionId]);

  const save = useCallback(
    async (next: FileShareVisibility) => {
      if (!sessionId || !filePath) return;
      setSaving(next);
      try {
        const share = await updateFileShare(sessionId, filePath, next);
        setVisibility(share.visibility);
        toast.success(share.visibility === "public" ? "Anyone with the link can view" : "Public link disabled");
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Could not update preview sharing");
      } finally {
        setSaving(null);
      }
    },
    [filePath, sessionId],
  );

  return { visibility, loading, saving, save };
}

function initialsFor(value: string): string {
  return value
    .split(" ")
    .map((word) => word[0] ?? "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
}
