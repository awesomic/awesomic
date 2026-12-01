import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { addProjectCollaborator } from "@/api/projects";
import type { WorkItemAssignee } from "@/api/work-items";
import type { AssigneePickOptions } from "@/components/project/assignee-picker/AssigneePicker";
import { useTeammates } from "@/hooks/use-teammates";
import { buildTalentBriefPath } from "./talent-brief-path";
import type { useTaskHeader } from "./use-task-header";

type TaskState = ReturnType<typeof useTaskHeader>;

/**
 * Who a task is assigned to: the picker's value, its change handler (it adds a person to the project
 * and opens the Talent brief when the choice asks for it) and the name for a row of the chat menu.
 * Shared by the task card's pill and the More menu's "Assign to" row.
 */
export function useTaskAssignee(state: TaskState) {
  const navigate = useNavigate();
  const item = state.detail?.workItem ?? null;
  const roster = useTeammates(item?.projectId ?? null);
  const value: WorkItemAssignee | null = item
    ? {
        kind: item.assigneeKind,
        ...(item.assigneeUserId ? { userId: item.assigneeUserId } : {}),
        ...(item.agentProvider ? { provider: item.agentProvider } : {}),
        ...(item.preferredTalentId ? { preferredTalentId: item.preferredTalentId } : {}),
      }
    : null;
  const onChange = (assignee: WorkItemAssignee, options: AssigneePickOptions) => {
    if (!item) return;
    void (async () => {
      try {
        if (options.addToProject && assignee.kind === "person" && assignee.userId) {
          await addProjectCollaborator(item.projectId, { userId: assignee.userId, role: "editor" });
        }
        const saved = await state.patch({ assignee });
        if (saved && options.useTalentBrief)
          navigate(
            buildTalentBriefPath(item.title, item.description, {
              workItemId: item.id,
              projectId: item.projectId,
              ...(assignee.preferredTalentId ? { talentId: assignee.preferredTalentId } : {}),
            }),
          );
      } catch {
        toast.error("Couldn't update assignment. Try again.");
      }
    })();
  };
  const name =
    value?.kind === "agent"
      ? "Agent"
      : value?.kind === "person"
        ? (roster.teammates.find((p) => p.id === value.userId)?.name ?? "Teammate")
        : value?.kind === "talent" || value?.kind === "match"
          ? "Vetted expert"
          : "Unassigned";
  return { value, onChange, name };
}
