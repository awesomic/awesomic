import { Archive } from "lucide-react";
import { useNavigate } from "react-router-dom";
import type { WorkItemDetail } from "@/api/work-items";
import type { ChatMenuItem } from "@/components/task/chat-menu";
import { useArchiveHumanTask } from "@/hooks/use-archive-human-task";
import { humanArchiveChatId } from "@/lib/human-archive";
import { HOME_PATH } from "@/lib/new-task-draft";

/**
 * The chat menu's "Archive task" for a person's task (a teammate's, a talent's or a match pending):
 * it leaves for My tasks at once, and the toast's Undo restores the card there. Null for an agent's.
 */
export function useChatArchiveItem(detail: WorkItemDetail | null): ChatMenuItem | null {
  const navigate = useNavigate();
  const { archive } = useArchiveHumanTask({ onArchiving: () => navigate(HOME_PATH, { viewTransition: true }) });
  const chatId = humanArchiveChatId(detail);
  if (!detail || !chatId) return null;
  const title = detail.workItem.title;
  return { key: "archive", label: "Archive task", icon: Archive, onSelect: () => archive({ id: chatId, title }) };
}
