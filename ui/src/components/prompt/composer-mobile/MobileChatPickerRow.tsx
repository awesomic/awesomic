import { type Dispatch, memo, type ReactElement, type RefObject, type SetStateAction } from "react";
import type { AgentModelId, AgentReasoningEffort, ImageModelId, SessionSkill, VideoModelId } from "@/api/agent-session";
import { MobileComposerSettingsDrawers } from "@/components/prompt/composer-mobile/MobileComposerSettingsDrawers";
import { MobileModelDrawer } from "@/components/prompt/composer-mobile/MobileModelDrawer";
import type { PromptComposerEditorHandle } from "@/components/prompt/PromptComposerEditor";
import type { agentModelPickerGroups } from "@/lib/agent-model-toggles";
import type { buildContextWindowStats } from "@/lib/context-window-stats";

export interface MobileChatPickerRowProps {
  sending: boolean;
  running: boolean;
  model: AgentModelId;
  favoriteModel: AgentModelId | null;
  reasoningEffort: AgentReasoningEffort;
  fixedReasoningEffort: AgentReasoningEffort | undefined;
  defaultImageModel: ImageModelId | null;
  defaultVideoModel: VideoModelId | null;
  contextStats: ReturnType<typeof buildContextWindowStats> | null;
  loadedSkills?: readonly SessionSkill[];
  sessionSpendUsd?: number | null;
  onCompact?: () => void;
  compacting?: boolean;
  modelGroups: ReturnType<typeof agentModelPickerGroups>;
  modelSheetOpen: boolean;
  modelSheetView: "root" | "image" | "video";
  effortSheetOpen: boolean;
  contextSheetOpen: boolean;
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  setModelSheetOpen: Dispatch<SetStateAction<boolean>>;
  setModelSheetView: Dispatch<SetStateAction<"root" | "image" | "video">>;
  setEffortSheetOpen: Dispatch<SetStateAction<boolean>>;
  setContextSheetOpen: Dispatch<SetStateAction<boolean>>;
  onModelChange: (model: AgentModelId) => void;
  onFavoriteModelChange: (model: AgentModelId) => void;
  onReasoningEffortChange: (effort: AgentReasoningEffort) => void;
  setDefaultImageModel: (model: ImageModelId) => void;
  setDefaultVideoModel: (model: VideoModelId) => void;
}

/**
 * What a chat picks its turn with on a phone: the model, the effort, the context
 * window. Its own component so the composer that hosts it stays a layout, the
 * way the new-chat page's adapter already is.
 */
export const MobileChatPickerRow = memo(function MobileChatPickerRow({
  sending,
  running,
  model,
  favoriteModel,
  reasoningEffort,
  fixedReasoningEffort,
  defaultImageModel,
  defaultVideoModel,
  contextStats,
  loadedSkills,
  sessionSpendUsd,
  onCompact,
  compacting,
  modelGroups,
  modelSheetOpen,
  modelSheetView,
  effortSheetOpen,
  contextSheetOpen,
  editorRef,
  setModelSheetOpen,
  setModelSheetView,
  setEffortSheetOpen,
  setContextSheetOpen,
  onModelChange,
  onFavoriteModelChange,
  onReasoningEffortChange,
  setDefaultImageModel,
  setDefaultVideoModel,
}: MobileChatPickerRowProps): ReactElement {
  return (
    // `contents` keeps the row's layout untouched; the marker lets the phone
    // stylesheet size the in-chat model, effort and context buttons.
    <div data-chat-settings-row className="contents">
      <MobileModelDrawer
        modelSheetOpen={modelSheetOpen}
        modelSheetView={modelSheetView}
        submitting={sending}
        creatingBusy={running}
        selectedModel={model}
        favoriteModel={favoriteModel}
        defaultImageModel={defaultImageModel}
        defaultVideoModel={defaultVideoModel}
        mobileModelGroups={modelGroups}
        editorRef={editorRef}
        setModelSheetOpen={setModelSheetOpen}
        setModelSheetView={setModelSheetView}
        handleModelChange={onModelChange}
        handleFavoriteModelChange={onFavoriteModelChange}
        setDefaultImageModel={setDefaultImageModel}
        setDefaultVideoModel={setDefaultVideoModel}
      />
      <MobileComposerSettingsDrawers
        effortSheetOpen={effortSheetOpen}
        contextSheetOpen={contextSheetOpen}
        submitting={sending}
        creatingBusy={running}
        reasoningEffort={reasoningEffort}
        fixedReasoningEffort={fixedReasoningEffort}
        model={model}
        contextStats={contextStats}
        {...(loadedSkills ? { loadedSkills } : {})}
        {...(sessionSpendUsd !== undefined ? { sessionSpendUsd } : {})}
        {...(onCompact ? { onCompact } : {})}
        {...(compacting ? { compacting } : {})}
        editorRef={editorRef}
        setEffortSheetOpen={setEffortSheetOpen}
        setContextSheetOpen={setContextSheetOpen}
        persistReasoningEffort={onReasoningEffortChange}
      />
    </div>
  );
});
