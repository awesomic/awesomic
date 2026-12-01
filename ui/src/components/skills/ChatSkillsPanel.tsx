import { useCallback, useState } from "react";
import { toast } from "sonner";
import type { Skill } from "@/api/skills";
import { likeSkill, unlikeSkill } from "@/api/skills";
import { SkillDetailView } from "@/components/skills/SkillDetailView";
import { SkillsBrowser } from "@/components/skills/SkillsBrowser";
import { useSkills } from "@/hooks/useSkills";

export interface ChatSkillSelection {
  slug: string;
  name: string;
}

interface ChatSkillsPanelProps {
  taskId: string | null;
  /** Real chat title, shown as the top target in the attach drawer. */
  taskName: string | null;
  projectId: string | null;
  /** Source path so the skill detail page can render a contextual back-arrow. */
  fromPath: string | null;
  /** Selected skill, lifted to the page so the panel header can show the breadcrumb. */
  selected: ChatSkillSelection | null;
  onSelect: (selection: ChatSkillSelection | null) => void;
  /** The split panel's compact layout. The project's own Skills tab uses the full one. */
  dense?: boolean;
}

/**
 * Chat-rail Skills tab: the same browser used on the full Skills page, scoped to
 * the current chat and laid out in a single compact column for the split panel.
 * Opening a skill shows its detail inside the panel (chat stays on the left);
 * the back arrow returns to the list without leaving the chat.
 */
export function ChatSkillsPanel({
  taskId,
  taskName,
  projectId,
  fromPath,
  selected,
  onSelect,
  dense = true,
}: ChatSkillsPanelProps) {
  const { skills, loading, error } = useSkills({ taskId, projectId });
  const [items, setItems] = useState<readonly Skill[] | null>(null);
  const [likeBusyId, setLikeBusyId] = useState<string | null>(null);
  const visibleSkills = items ?? skills;

  const replaceSkill = useCallback(
    (updated: Skill) => {
      setItems((current) => (current ?? skills).map((skill) => (skill.id === updated.id ? updated : skill)));
    },
    [skills],
  );

  const toggleLike = useCallback(
    async (skill: Skill) => {
      setLikeBusyId(skill.id);
      try {
        const result = skill.likedByMe ? await unlikeSkill(skill.slug) : await likeSkill(skill.slug);
        replaceSkill(result.skill);
      } catch (err) {
        toast.error(`Could not update like: ${err instanceof Error ? err.message : "unknown error"}`);
      } finally {
        setLikeBusyId(null);
      }
    },
    [replaceSkill],
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-6">
      {selected ? (
        <SkillDetailView
          slug={selected.slug}
          taskId={taskId}
          taskName={taskName}
          projectId={projectId}
          backFrom={fromPath}
          onBack={() => onSelect(null)}
          dense={dense}
        />
      ) : (
        <SkillsBrowser
          skills={visibleSkills}
          loading={loading}
          error={error}
          taskId={taskId}
          taskName={taskName}
          projectId={projectId}
          fromPath={fromPath}
          likeBusyId={likeBusyId}
          onToggleLike={(skill) => void toggleLike(skill)}
          onChanged={replaceSkill}
          onOpenSkill={(skill) => onSelect({ slug: skill.slug, name: skill.name })}
          dense={dense}
        />
      )}
    </div>
  );
}
