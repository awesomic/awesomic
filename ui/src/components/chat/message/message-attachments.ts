import type { PromptAttachment } from "../../../api/agent-session";
import type { ChatMessageAttachment } from "../../../api/chat-v1-types";

/** A people message's project files, in the shape the shared attachment renderer draws. */
export function chatMessagePromptAttachments(
  attachments: readonly ChatMessageAttachment[] | undefined,
): PromptAttachment[] {
  return (attachments ?? []).map((file) => ({
    type: file.mimeType?.startsWith("image/") ? "image" : "file",
    fileId: file.id,
    name: file.name,
    mimeType: file.mimeType,
  }));
}
