import { useState } from "react";
import { type ChatSkillSelection, ChatSkillsPanel } from "@/components/skills/ChatSkillsPanel";

interface ProjectSkillsViewProps {
  projectId: string | null | undefined;
  /** Source path so a skill detail can offer a contextual back-arrow. */
  fromPath: string;
}

/**
 * The project's Skills tab: the same panel a chat shows, scoped to the project
 * instead of the chat. The selected skill lives here so switching project drops
 * the selection — a skill of another project must not stay open.
 */
export function ProjectSkillsView({ projectId, fromPath }: ProjectSkillsViewProps) {
  const scope = projectId ?? "";
  const [selectedScope, setSelectedScope] = useState(scope);
  const [selected, setSelected] = useState<ChatSkillSelection | null>(null);
  if (selectedScope !== scope) {
    setSelectedScope(scope);
    setSelected(null);
  }

  return (
    <ChatSkillsPanel
      taskId={null}
      taskName={null}
      projectId={projectId ?? null}
      fromPath={fromPath}
      selected={selected}
      onSelect={setSelected}
      dense={false}
    />
  );
}
