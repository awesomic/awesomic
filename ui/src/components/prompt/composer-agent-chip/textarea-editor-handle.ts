import type { PromptComposerEditorHandle } from "../PromptComposerEditor";
import type { PromptDocumentSelection } from "../prompt-document";

/**
 * The rich prompt editor's handle over a plain textarea, so shared controls
 * that read or restore the caret (voice dictation) work on the people-chat composer.
 */
export function textareaEditorHandle(getTextarea: () => HTMLTextAreaElement | null): PromptComposerEditorHandle {
  const focus = (selection?: PromptDocumentSelection) => {
    const textarea = getTextarea();
    if (!textarea) return;
    textarea.focus();
    if (selection) textarea.setSelectionRange(selection.start, selection.end);
  };
  return {
    focus,
    focusAfterDocumentChange: (selection) => requestAnimationFrame(() => focus(selection)),
    getSelection: () => {
      const textarea = getTextarea();
      const end = textarea?.value.length ?? 0;
      return { start: textarea?.selectionStart ?? end, end: textarea?.selectionEnd ?? end };
    },
  };
}
