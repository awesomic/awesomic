import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { useTeamModelAllowlist } from "../../hooks/use-team-model-allowlist";
import { agentModelPickerGroups } from "../../lib/agent-model-toggles";
import { type AgentModelId, getAgentProviderLabel } from "../../lib/agent-models";
import { useTrialModelPolicy } from "../../lib/trial-model-policy";
import { useProjectStore } from "../../stores/project-store";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { ComposerProjectPicker, NEW_PROJECT_SENTINEL } from "../project/composer-project-picker";
import { type ProjectCreateInput, ProjectCreatePanel } from "../project/ProjectCreatePanel";
import { useMobileViewport } from "../project/recents-mobile/use-mobile-viewport";
import { AgentModelBrandIcon } from "../task-settings/agent-model-brand-icon";
import {
  Field,
  FieldLabel,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "../ui";

/**
 * The agent and project of a group made with an agent: a plain select of every model the viewer can
 * run (the same list as the New task model picker) and the New task project picker.
 */
export function GroupAgentFields({
  teamId,
  model,
  onModelChange,
  projectId,
  onProjectChange,
  disabled,
}: {
  teamId: string | null;
  model: AgentModelId;
  onModelChange: (model: AgentModelId) => void;
  projectId: string | null;
  onProjectChange: (projectId: string) => void;
  disabled: boolean;
}) {
  const mobile = useMobileViewport();
  const projects = useProjectStore((s) => s.projects);
  const loading = useProjectStore((s) => s.isLoading);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const createProject = useProjectStore((s) => s.createProject);
  const modelToggles = useUserPreferencesStore((s) => s.modelToggles);
  const teamModelAllowlist = useTeamModelAllowlist();
  const trialPolicy = useTrialModelPolicy();
  const modelGroups = useMemo(
    () => agentModelPickerGroups(modelToggles, model, teamModelAllowlist, trialPolicy?.models ?? null),
    [modelToggles, model, teamModelAllowlist, trialPolicy],
  );
  const [picking, setPicking] = useState(false);
  const [creating, setCreating] = useState(false);
  const [creatingBusy, setCreatingBusy] = useState(false);
  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);
  // Projects the group's agents can work in: active ones the viewer can edit, in the group's team.
  const editable = useMemo(
    () =>
      projects.filter(
        (project) =>
          project.currentUserCanEdit &&
          project.status === "active" &&
          project.kind === "standard" &&
          project.teamId === teamId,
      ),
    [projects, teamId],
  );
  const create = async (input: ProjectCreateInput) => {
    setCreatingBusy(true);
    try {
      const project = await createProject(input);
      setCreating(false);
      onProjectChange(project.id);
    } catch (err) {
      toast.error(`Couldn't create project: ${err instanceof Error ? err.message : "unknown"}`);
    } finally {
      setCreatingBusy(false);
    }
  };
  return (
    <div className="grid grid-cols-2 gap-3">
      <Field>
        <FieldLabel htmlFor="new-group-agent">Agent</FieldLabel>
        <Select value={model} onValueChange={(value) => onModelChange(value as AgentModelId)} disabled={disabled}>
          <SelectTrigger id="new-group-agent" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {modelGroups.map((group) => (
              <SelectGroup key={group.provider}>
                <SelectLabel>{getAgentProviderLabel(group.provider)}</SelectLabel>
                {group.rows.map(({ option, locked }) => (
                  <SelectItem key={option.id} value={option.id} disabled={locked}>
                    <AgentModelBrandIcon model={option} />
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field>
        <FieldLabel>Project</FieldLabel>
        <ComposerProjectPicker
          mobile={mobile}
          layout="field"
          placeholder="Choose project"
          open={picking}
          onOpenChange={setPicking}
          projects={editable}
          selectedProject={editable.find((project) => project.id === projectId) ?? null}
          loading={loading}
          disabled={disabled}
          createDisabled={false}
          onSelect={(id) => (id === NEW_PROJECT_SENTINEL ? setCreating(true) : onProjectChange(id))}
        />
      </Field>
      <ProjectCreatePanel
        open={creating}
        busy={creatingBusy}
        onClose={() => setCreating(false)}
        onSubmit={(input) => void create(input)}
      />
    </div>
  );
}
