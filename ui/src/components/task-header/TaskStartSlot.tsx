import type { ReactNode } from "react";
import { StartChatEmptyState } from "./StartChatEmptyState";
import { useTaskHeader } from "./use-task-header";
/** Mount only after the canonical transcript has loaded empty. */
export function TaskStartSlot({ chatId, children }: { chatId: string; children?: ReactNode }) {
  const state = useTaskHeader(chatId);
  if (!state.detail || state.detail.workItem.stage !== "todo") return <>{children}</>;
  return (
    <>
      <StartChatEmptyState item={state.detail.workItem} canEdit={state.canEdit} onStarted={state.reload} />
      {children}
    </>
  );
}
