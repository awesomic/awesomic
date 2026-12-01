// Not in the open-source edition. Private source: same path.
// No talent hiring in this edition: the task's text opens as a new-task draft.
import { buildNewTaskPathForDraft } from "@/lib/new-task-draft";

export function buildTalentBriefPath(
  title: string,
  description: string | null,
  _context: { workItemId?: string; talentId?: string; projectId?: string } = {},
): string {
  return buildNewTaskPathForDraft([title.trim(), description?.trim()].filter(Boolean).join("\n\n"));
}
