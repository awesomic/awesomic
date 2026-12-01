import { useCallback, useState } from "react";

export interface ChatRenamePolicyInput {
  /** Edit rights on the chat's project. */
  canEdit: boolean;
  projectId: string | null;
  mobileViewport: boolean;
  embedded: boolean;
  isCommentMode: boolean;
}

/**
 * Who may rename a chat, and from where. A chat can live outside a project, and
 * the chat lists already let those be renamed by whoever opens them, so the
 * phone header follows the lists rather than a project permission a
 * project-less chat can never satisfy. The chat menu offers Rename only where a
 * header title can take it: not in an embedded panel or comment mode, and on a
 * desktop only with project edit rights (the breadcrumb title's own rule).
 */
export function chatRenamePolicy({
  canEdit,
  projectId,
  mobileViewport,
  embedded,
  isCommentMode,
}: ChatRenamePolicyInput): {
  canRenameTitle: boolean;
  canRenameFromMenu: boolean;
} {
  const canRenameTitle = canEdit || projectId === null;
  return {
    canRenameTitle,
    canRenameFromMenu: !embedded && !isCommentMode && (mobileViewport ? canRenameTitle : canEdit),
  };
}

/**
 * The chat menu's Rename: bumps a counter the header title watches (through
 * `useRenameRequest`) so the title opens its own inline field.
 */
export function useChatRenameRequest(input: ChatRenamePolicyInput): {
  renameRequest: number;
  canRenameTitle: boolean;
  menuRenameProps: { onRenameChat?: () => void };
} {
  const [renameRequest, setRenameRequest] = useState(0);
  const requestRename = useCallback(() => setRenameRequest((n) => n + 1), []);
  const { canRenameTitle, canRenameFromMenu } = chatRenamePolicy(input);
  return { renameRequest, canRenameTitle, menuRenameProps: canRenameFromMenu ? { onRenameChat: requestRename } : {} };
}
