import type { PreviewCommentConfig } from "@/components/comments/MarkdownCommentLayer";
import { previewTypeForPath } from "@/lib/preview-type";

export interface AgentV2PreviewAnnotationsInput {
  taskId: string;
  /** The file the split preview shows. */
  activePreviewPath: string | null;
  /** The file a preview companion pane shows beside a hoisted chat, if any. */
  companionPreviewPath: string | null;
  isCommentMode: boolean;
  isEditMode: boolean;
  /** A pinned historical version or an archived session: neither takes comments or edits. */
  readOnly: boolean;
  /**
   * This pane owns the edit session. Only the owner picks elements and reports its page's scope;
   * a second pane showing another page must not feed selectors into the session.
   */
  ownsEditSession: boolean;
  artifactVersion: number;
  canSendToChat: boolean;
}

export interface AgentV2PreviewAnnotations {
  /** The preview takes comments: pins on an HTML page, passages of a Markdown document. */
  commentable: boolean;
  comment: PreviewCommentConfig | null;
  /** The visual editor; HTML pages only. */
  edit: { interactive: boolean } | null;
  /** The file whose threads the Comments panel lists. */
  panelTargetPath: string | null;
}

/** What the chat's split preview offers for comments and edits on the file it shows. */
export function agentV2PreviewAnnotations({
  taskId,
  activePreviewPath,
  companionPreviewPath,
  isCommentMode,
  isEditMode,
  readOnly,
  ownsEditSession,
  artifactVersion,
  canSendToChat,
}: AgentV2PreviewAnnotationsInput): AgentV2PreviewAnnotations {
  const type = previewTypeForPath(activePreviewPath);
  const commentable = type === "html" || type === "markdown";
  return {
    commentable,
    comment:
      commentable && activePreviewPath && !isEditMode && !readOnly
        ? { taskId, targetPath: activePreviewPath, interactive: isCommentMode, artifactVersion, canSendToChat }
        : null,
    edit: type === "html" && isEditMode && ownsEditSession && !readOnly ? { interactive: isEditMode } : null,
    panelTargetPath: companionPreviewPath ?? activePreviewPath,
  };
}
