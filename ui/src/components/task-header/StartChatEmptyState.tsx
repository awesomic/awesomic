import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { WorkItem } from "@/api/chat-v1-types";
import { type WorkItemAssignee, workItemsApi } from "@/api/work-items";
import { AssigneePicker } from "@/components/project/assignee-picker/AssigneePicker";
import { Button } from "@/components/ui";
import { buildTalentBriefPath } from "./talent-brief-path";
export function StartChatEmptyState({
  item,
  canEdit,
  onStarted,
}: {
  item: WorkItem;
  canEdit: boolean;
  onStarted: () => Promise<void>;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [assignee, setAssignee] = useState<WorkItemAssignee>({
    kind: item.assigneeKind,
    ...(item.assigneeUserId ? { userId: item.assigneeUserId } : {}),
    ...(item.agentProvider ? { provider: item.agentProvider } : {}),
    ...(item.preferredTalentId ? { preferredTalentId: item.preferredTalentId } : {}),
  });
  const [addToProject, setAddToProject] = useState(false);
  const start = async () => {
    if (!assignee.kind) return;
    if (assignee.kind === "talent" || assignee.kind === "match") {
      navigate(
        buildTalentBriefPath(item.title, item.description, {
          workItemId: item.id,
          projectId: item.projectId,
          ...(assignee.preferredTalentId ? { talentId: assignee.preferredTalentId } : {}),
        }),
      );
      return;
    }
    setBusy(true);
    try {
      const result = await workItemsApi.start(item.id, { assignee, addToProject });
      await onStarted();
      navigate(`/tasks/${result.chatId}`);
    } catch {
      toast.error("Couldn't start chat. Your task is saved; try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section
      className="mx-auto flex w-full max-w-xl flex-col items-center gap-4 p-6 text-center"
      aria-label="Start task chat"
    >
      <h2 className="text-lg font-semibold">Ready to start?</h2>
      <p className="whitespace-pre-wrap text-sm text-muted-foreground">
        {item.description || "Choose who will work on this task, then start the conversation."}
      </p>
      <AssigneePicker
        projectId={item.projectId}
        value={assignee}
        disabled={!canEdit || busy}
        onChange={(value, options) => {
          setAssignee(value);
          setAddToProject(options.addToProject);
        }}
      />
      <Button disabled={!canEdit || busy || !assignee.kind} onClick={() => void start()}>
        {busy ? "Starting…" : "Start chat"}
      </Button>
    </section>
  );
}
