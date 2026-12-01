import type { ReactElement } from "react";
import { useNavigate } from "react-router-dom";
import type { Project } from "@/api/projects";
import { ConnectedList } from "@/components/connect/ConnectedList";

interface ProjectSettingsPanelProps {
  project: Project | null;
  disabled?: boolean;
}

export function ProjectSettingsPanel({ project, disabled = false }: ProjectSettingsPanelProps): ReactElement {
  const navigate = useNavigate();
  if (!project) return <p className="text-sm text-muted-foreground">Project settings are unavailable.</p>;
  return (
    <div className="space-y-3">
      {disabled ? (
        <p className="text-sm text-muted-foreground">You can view connections but can’t change them.</p>
      ) : null}
      <ConnectedList
        scope="project"
        scopeId={project.id}
        {...(disabled
          ? {}
          : { onBrowse: () => navigate(`/explore?type=apps&project=${encodeURIComponent(project.id)}`) })}
      />
    </div>
  );
}
