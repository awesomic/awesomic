import { useCallback } from "react";
import { secureUuid } from "../../utils/uuid";
import { createImageAttachmentDraft, type PromptAttachmentDraft } from "./ImageAttachmentControl";
import { createPastedTextAttachmentFile, shouldConvertPastedTextToAttachment } from "./pasted-text-attachment";
import type { PromptDocumentSelection } from "./prompt-document";

export function useComposerPaste({
  attachments,
  insert,
}: {
  attachments: readonly PromptAttachmentDraft[];
  insert: (drafts: PromptAttachmentDraft[], selection?: PromptDocumentSelection) => void;
}) {
  const onPasteFiles = useCallback(
    (files: File[], selection: PromptDocumentSelection) => insert(files.map(createImageAttachmentDraft), selection),
    [insert],
  );
  const onPasteText = useCallback(
    (text: string, selection: PromptDocumentSelection): boolean => {
      if (!shouldConvertPastedTextToAttachment(text)) return false;
      const file = createPastedTextAttachmentFile(text, {
        existingFileNames: attachments.map((draft) => draft.file?.name ?? draft.existing?.name ?? ""),
      });
      insert([{ id: secureUuid(), file, previewUrl: null, maskFile: null, deferred: true }], selection);
      return true;
    },
    [attachments, insert],
  );
  return { onPasteFiles, onPasteText, onDropText: onPasteText };
}
