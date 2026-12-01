import { type ReactNode, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import type { Skill, SkillBinding, SkillScope } from "@/api/skills";
import { bindSkill, listSkillBindings, unbindSkill } from "@/api/skills";
import type { ConnectSheetCopy } from "@/components/apps/connect-sheet-copy";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui";
import { useEditableProjectPicker } from "@/hooks/use-editable-projects";
import { useAuthStore } from "@/stores/auth-store";
import { ConnectCard, type ConnectTarget } from "./ConnectCard";
import type { ConnectScope } from "./ScopeSplitButton";

export function ConnectDialog({
  target,
  open,
  onOpenChange,
  projects,
  onAdd,
  onRemove,
  addedScope,
  busy,
  allowTeam,
  teamReason,
  projectReason,
  onRetryProjects,
  appCopy,
  trigger,
}: {
  target: ConnectTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects?: { id: string; name: string }[];
  onAdd: (scope: ConnectScope) => void;
  onRemove?: () => void;
  addedScope?: string | null;
  busy?: boolean;
  allowTeam?: boolean;
  teamReason?: string;
  projectReason?: string;
  onRetryProjects?: () => void;
  appCopy?: ConnectSheetCopy;
  trigger?: ReactNode;
}) {
  const [changing, setChanging] = useState(false);
  if (!target) return null;
  const name = target.kind === "app" ? target.app.name : target.skill.name;
  const cardProps = {
    target,
    projects: projects ?? [],
    busy: busy ?? false,
    addedScope: changing ? null : (addedScope ?? null),
    onAdd: (scope: ConnectScope) => {
      onAdd(scope);
      setChanging(false);
    },
    onChange: () => setChanging(true),
    ...(allowTeam === undefined ? {} : { allowTeam }),
    ...(teamReason ? { teamReason } : {}),
    ...(projectReason ? { projectReason } : {}),
    ...(onRetryProjects ? { onRetryProjects } : {}),
    ...(appCopy ? { appCopy } : {}),
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) setChanging(false);
    onOpenChange(nextOpen);
  };
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {trigger ? <DialogTrigger asChild>{trigger}</DialogTrigger> : null}
      <DialogContent size="fullscreen-phone" className="space-y-3 not-phone:max-w-lg!">
        <DialogHeader className="gap-1">
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription>Choose who can use this connection. You can change it later.</DialogDescription>
        </DialogHeader>
        <ConnectCard {...cardProps} {...(onRemove ? { onRemove } : {})} />
      </DialogContent>
    </Dialog>
  );
}

export function SkillConnectDialog({
  skill,
  trigger,
  onChanged,
  projectId = null,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  skill: Skill;
  trigger?: ReactNode;
  onChanged?: (skill: Skill, readyForComposer: boolean) => void;
  projectId?: string | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const user = useAuthStore((state) => state.user);
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = controlledOnOpenChange ?? setInternalOpen;
  const [busy, setBusy] = useState(false);
  const { projects } = useEditableProjectPicker(open);
  const [bindings, setBindings] = useState<SkillBinding[]>([]);
  const canAddForTeam = user?.teamRole === "owner" || user?.teamRole === "admin";
  const editableProjectIds = new Set(projects.map((project) => project.id));
  const current = bindings.find((binding) =>
    binding.scopeType === "user"
      ? binding.scopeId === user?.id
      : binding.scopeType === "project"
        ? editableProjectIds.has(binding.scopeId ?? "")
        : binding.scopeType === "team" && binding.teamId === user?.teamId,
  );

  const load = useCallback(async () => {
    try {
      setBindings((await listSkillBindings(skill.slug)).bindings);
    } catch (error) {
      toast.error(`Could not load skill access: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }, [skill.slug]);

  useEffect(() => {
    if (open) void load();
  }, [load, open]);

  const replaceBindings = async (scope: ConnectScope | null) => {
    setBusy(true);
    try {
      let latest = skill;
      if (current) latest = (await unbindSkill(skill.slug, current.scopeType, current.scopeId)).skill;
      try {
        if (scope) {
          const scopeType: SkillScope = scope.type;
          const scopeId = scope.type === "project" ? scope.id : null;
          latest = (await bindSkill(skill.slug, scopeType, scopeId)).skill;
        }
      } catch (error) {
        if (current) {
          await bindSkill(skill.slug, current.scopeType, current.scopeType === "project" ? current.scopeId : null);
        }
        throw error;
      }
      const remaining = current ? bindings.filter((binding) => binding !== current) : bindings;
      const nextBindings: SkillBinding[] = scope
        ? [
            ...remaining,
            {
              teamId: user?.teamId ?? "",
              scopeType: scope.type,
              scopeId: scope.type === "project" ? scope.id : scope.type === "user" ? (user?.id ?? null) : null,
            },
          ]
        : remaining;
      setBindings(nextBindings);
      const readyForComposer = nextBindings.some((binding) =>
        binding.scopeType === "user"
          ? binding.scopeId === user?.id
          : binding.scopeType === "team"
            ? binding.teamId === user?.teamId
            : binding.scopeType === "project" && binding.scopeId === projectId,
      );
      onChanged?.(latest, readyForComposer);
      await load();
      toast.success(scope ? `${skill.name} added` : `${skill.name} removed`);
    } catch (error) {
      toast.error(`Could not update skill access: ${error instanceof Error ? error.message : "unknown error"}`);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const currentProject =
    current?.scopeType === "project" ? projects.find((project) => project.id === current.scopeId) : null;
  const addedScope = current
    ? current.scopeType === "user"
      ? "Just me"
      : current.scopeType === "team"
        ? "Whole team"
        : (currentProject?.name ?? "a project")
    : null;

  return (
    <ConnectDialog
      target={{ kind: "skill", skill }}
      open={open}
      onOpenChange={setOpen}
      projects={projects}
      busy={busy}
      addedScope={addedScope}
      allowTeam={canAddForTeam}
      teamReason="Only team admins can add for the whole team"
      onAdd={(scope) => void replaceBindings(scope)}
      onRemove={() => void replaceBindings(null)}
      trigger={trigger}
    />
  );
}
