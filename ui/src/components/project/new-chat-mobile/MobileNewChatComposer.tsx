import { type Dispatch, memo, type ReactNode, type RefObject, type SetStateAction, useCallback } from "react";
import { toast } from "sonner";
import { MobileComposerLayout } from "@/components/prompt/composer-mobile/MobileComposerLayout";
import { NEW_CHAT_ROW_MIN_SCALE } from "@/components/prompt/composer-mobile/use-fit-row-scale";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import type { PromptDocumentSelection } from "@/components/prompt/prompt-document";
import { NEW_TASK_SUBMIT_ARIA_LABEL, NEW_TASK_SUBMIT_LABEL } from "../new-chat-submit-copy";

export interface MobileNewChatComposerProps {
  collapsed: boolean;
  voiceBusy: boolean;
  canSubmit: boolean;
  submitting: boolean;
  noEditableProjects: boolean;
  pendingVoiceStart: boolean;
  projectId: string | null;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  editorNode: ReactNode;
  editorAuxNode: ReactNode;
  addButton: ReactNode;
  mobileAddDrawer: ReactNode;
  settingsRow: ReactNode;
  handleSubmit: () => void;
  handleVoiceTranscript: (transcript: string, selection: PromptDocumentSelection) => void;
  setCollapsed: (collapsed: boolean) => void;
  setPendingVoiceStart: Dispatch<SetStateAction<boolean>>;
  setVoiceBusy: Dispatch<SetStateAction<boolean>>;
}

export const MobileNewChatComposer = memo(function MobileNewChatComposer(props: MobileNewChatComposerProps) {
  const {
    collapsed,
    voiceBusy,
    canSubmit,
    submitting,
    noEditableProjects,
    pendingVoiceStart,
    projectId,
    editorRef,
    editorNode,
    editorAuxNode,
    addButton,
    mobileAddDrawer,
    settingsRow,
    handleSubmit,
    handleVoiceTranscript,
    setCollapsed,
    setPendingVoiceStart,
    setVoiceBusy,
  } = props;
  const handleExpandForVoice = useCallback(() => {
    setCollapsed(false);
    setPendingVoiceStart(true);
  }, [setCollapsed, setPendingVoiceStart]);
  const handleVoiceAutoStartConsumed = useCallback(() => setPendingVoiceStart(false), [setPendingVoiceStart]);
  const handleVoiceError = useCallback((message: string) => toast.error(message), []);

  return (
    <MobileComposerLayout
      collapsed={collapsed}
      voiceBusy={voiceBusy}
      submitting={submitting}
      disabled={noEditableProjects}
      canSubmit={canSubmit}
      pendingVoiceStart={pendingVoiceStart}
      projectId={projectId}
      editorRef={editorRef}
      editorNode={editorNode}
      editorAuxNode={editorAuxNode}
      addButton={addButton}
      addDrawer={mobileAddDrawer}
      hideVoiceDeviceSelector
      submitLabel={NEW_TASK_SUBMIT_LABEL}
      submitAriaLabel={NEW_TASK_SUBMIT_ARIA_LABEL}
      onExpandForVoice={handleExpandForVoice}
      onSubmit={handleSubmit}
      onVoiceTranscript={handleVoiceTranscript}
      onVoiceBusyChange={setVoiceBusy}
      onVoiceAutoStartConsumed={handleVoiceAutoStartConsumed}
      onVoiceError={handleVoiceError}
      // One row: Add, the "Agent ▾" chip and the settings capsule, then mic and a round Send.
      // Dictating, that row becomes the recording bar and the prompt stays readable above it.
      singleActionRow
      addButtonFirst
      dictationTakesRow
      minRowScale={NEW_CHAT_ROW_MIN_SCALE}
      sendIcon="up"
      settingsRow={settingsRow}
    />
  );
});
