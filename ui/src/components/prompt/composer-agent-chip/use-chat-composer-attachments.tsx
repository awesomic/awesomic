import { type ClipboardEvent, type ReactNode, useCallback, useRef, useState } from "react";
import type { ChatDetail } from "../../../api/chat-v1-types";
import {
  createImageAttachmentDraft,
  PromptAttachmentAtom,
  type PromptAttachmentDraft,
} from "../ImageAttachmentControl";
import { PromptAttachmentPreviewDialog, type PromptAttachmentPreviewTarget } from "../PromptAttachmentPreviewDialog";
import { ATTACHMENT_LIMIT_MESSAGE, MAX_PROMPT_ATTACHMENTS } from "../prompt-attachments";
import { useComposerPaste } from "../use-composer-paste";
import { usePromptAttachmentUploads } from "../use-prompt-attachment-uploads";
import { usePromptAttachments } from "../use-prompt-attachments";

/**
 * Files ride on group messages (and their threads) as project files, and on DM messages as files
 * only the two people in the DM can open.
 */
function chatAttachmentsEnabled(chat: Pick<ChatDetail, "kind" | "project" | "canEdit">): boolean {
  if (chat.kind === "dm") return true;
  return (chat.kind === "group_chat" || chat.kind === "thread") && Boolean(chat.project) && chat.canEdit !== false;
}

/** Where a people chat's files upload: a project's Files, or privately into one DM. */
export type ChatAttachTarget = { kind: "project"; projectId: string } | { kind: "dm"; chatId: string };

/** The upload target of `chat`'s composer, or null when files are off there. */
export function chatAttachTarget(
  chat: Pick<ChatDetail, "id" | "kind" | "project" | "canEdit">,
): ChatAttachTarget | null {
  if (!chatAttachmentsEnabled(chat)) return null;
  if (chat.kind === "dm") return { kind: "dm", chatId: chat.id };
  return chat.project ? { kind: "project", projectId: chat.project.id } : null;
}

/**
 * Composer file attachments over the shared prompt attachment hooks. In a group
 * chat files upload as plain project files, so they show in Files as soon as
 * they land; in a DM they upload privately into that DM and never show in
 * Files. Removing a draft before send leaves its file there. A null target
 * turns attachments off.
 */
export function useChatComposerAttachments({
  target,
  draftKey,
  disabled,
  onError,
}: {
  target: ChatAttachTarget | null;
  draftKey: string;
  disabled: boolean;
  onError: (message: string) => void;
}) {
  const enabled = target !== null;
  const key = draftKey;
  const onLimit = useCallback(() => onError(ATTACHMENT_LIMIT_MESSAGE), [onError]);
  const { promptAttachments, appendPromptAttachments, setPromptAttachments } = usePromptAttachments(
    MAX_PROMPT_ATTACHMENTS,
    onLimit,
    key,
  );
  const drafts = enabled ? promptAttachments : EMPTY_DRAFTS;
  const uploads = usePromptAttachmentUploads(
    target === null ? null : target.kind === "dm" ? target.chatId : target.projectId,
    drafts,
    key,
    { purpose: target?.kind === "dm" ? "private_chat_file" : "project_file" },
  );
  const [preview, setPreview] = useState<PromptAttachmentPreviewTarget | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  const insert = useCallback(
    (incoming: PromptAttachmentDraft[]) => void appendPromptAttachments(incoming),
    [appendPromptAttachments],
  );
  const paste = useComposerPaste({ attachments: drafts, insert });
  const remove = useCallback(
    (id: string) => setPromptAttachments((current) => current.filter((draft) => draft.id !== id)),
    [setPromptAttachments],
  );

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!enabled) return;
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end } = event.currentTarget;
    paste.onPasteFiles(files, { start, end });
  };

  /** The hidden picker the composer's "+" menu opens; rendered only where files are allowed. */
  const fileInput: ReactNode = enabled ? (
    <input
      ref={input}
      type="file"
      multiple
      hidden
      aria-hidden="true"
      tabIndex={-1}
      onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        insert(files.map(createImageAttachmentDraft));
      }}
    />
  ) : null;
  const openFilePicker = useCallback(() => {
    if (enabled && !disabled) input.current?.click();
  }, [enabled, disabled]);

  const atoms: ReactNode =
    drafts.length > 0 ? (
      <div className="flex flex-wrap gap-1.5">
        {drafts.map((draft) => (
          <PromptAttachmentAtom
            key={draft.id}
            draft={draft}
            disabled={disabled}
            {...(uploads.uploadStates[draft.id] ? { uploadState: uploads.uploadStates[draft.id] } : {})}
            onRetryUpload={(id) => void uploads.retryUpload(id)}
            onRemove={remove}
            onPreview={setPreview}
          />
        ))}
        {preview ? <PromptAttachmentPreviewDialog target={preview} onClose={() => setPreview(null)} /> : null}
      </div>
    ) : null;

  return {
    enabled,
    hasFiles: drafts.length > 0,
    fileInput,
    openFilePicker,
    atoms,
    onPaste,
    /** Waits for every draft's upload; resolves the project file ids in draft order. */
    prepare: async (): Promise<string[]> =>
      drafts.length ? (await uploads.prepareDeferredUploads()).map((attachment) => attachment.fileId) : [],
    clear: () => setPromptAttachments([]),
  };
}

const EMPTY_DRAFTS: PromptAttachmentDraft[] = [];
