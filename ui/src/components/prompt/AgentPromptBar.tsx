import {
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  AgentModelId,
  AgentProvider,
  AgentReasoningEffort,
  PromptAttachment,
  SendMessageArtifactContext,
  SendMessageVideoContext,
  SessionSkill,
} from "@/api/agent-session";
import { sendCommentsToAI } from "@/api/comments";
import type { Skill } from "@/api/skills";
import { ComposerSettingsCard } from "@/components/project/new-chat-mobile/composer-settings-card";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { useResponsibilitySwitchShown } from "@/components/project/use-responsibility-switch-shown";
import {
  MobileComposerAddButton,
  MobileComposerAddDrawer,
} from "@/components/prompt/composer-mobile/MobileComposerAdd";
import { MobileComposerLayout } from "@/components/prompt/composer-mobile/MobileComposerLayout";
import {
  MOBILE_COMPOSER_GROW_CLASS,
  MOBILE_COMPOSER_SURFACE_ATTR,
  mobileComposerSurfaceClass,
} from "@/components/prompt/composer-mobile/mobile-composer-surface";
import { useCloseOnShellSwitch } from "@/components/prompt/composer-mobile/use-close-on-shell-switch";
import { NEW_CHAT_ROW_MIN_SCALE, newChatRowTrackRem } from "@/components/prompt/composer-mobile/use-fit-row-scale";
import { useMobileComposerCollapse } from "@/components/prompt/composer-mobile/use-mobile-composer-collapse";
import { useMobileComposerDock } from "@/components/prompt/composer-mobile/use-mobile-composer-dock";
import { AgentModelSelector } from "@/components/task-settings/AgentModelSelector";
import { cn } from "@/components/ui/cn";
import { type ContextWindowStats, shouldShowContextWindowStats } from "@/lib/context-window-stats";
import type { ImageModelId } from "@/lib/image-models";
import { sendMessageReportingFiles } from "@/lib/send-message-reporting-files";
import {
  adjustInsertionIndexForTextEdit,
  type ConsumedSkillPlacement,
  consumeSkillSlashTokens,
  mapIndexAfterConsumingSkillSlashTokens,
} from "@/lib/skill-slash";
import type { VideoModelId } from "@/lib/video-models";
import { useAppUpdateBlocker } from "../../hooks/use-app-update-safety";
import { useTeamModelAllowlist } from "../../hooks/use-team-model-allowlist";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../../lib/agent-model-toggles";
import { DEFAULT_REASONING, getModel, modelToProvider } from "../../lib/agent-models";
import * as turnSubmission from "../../lib/agent-v2-page-status";
// Relative import: the `@/` alias fails to resolve for this real (unmocked) lib
// under `bun test` in AgentPromptBar.test.tsx (AGENTS.md § Conditional gotchas).
import { editComposerMentionText } from "../../lib/chat-mentions";
import { droppableFiles, isFileDrag, nextDragDepth } from "../../lib/drag-drop";
import { insertPromptTranscript } from "../../lib/prompt-transcript";
import { TABLET_TOUCH_TOOLBAR } from "../../lib/tablet-touch";
import {
  runTaskConversationMutation,
  type TaskConversationAccessLossHandler,
} from "../../lib/task-conversation-access-loss";
import { trialAgentReasoningEffort, useTrialModelPolicy } from "../../lib/trial-model-policy";
import { useCommentStore } from "../../stores/comment-store";
import { useComposerAttachmentStore } from "../../stores/composer-attachment-store";
import { useComposerPrefillStore } from "../../stores/composer-prefill-store";
import { useChipsForKey } from "../../stores/imports-store";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { secureUuid, uuid } from "../../utils/uuid";
import { ImageAnnotationDialog } from "../chat/ImageAnnotationDialog";
import { AgentPauseButton } from "./agent-pause-button";
import { submitBriefAnswer } from "./brief-answer-submit";
import { CommentChipsRow } from "./CommentChipsRow";
import { ComposerChipRow } from "./ComposerChipRow";
import { ComposerStatusLine, composerStatusText } from "./ComposerStatusLine";
import { ContextWindowStatsButton } from "./ContextWindowStatsButton";
import { ChatComposerStyleScope } from "./chat-composer-style-scope";
import { ChatSendButton } from "./chat-send-button";
import { ComposerMentionLayer } from "./composer-agent-chip/ComposerMentionLayer";
import { composerWithCancelledFollowUps, type FollowUpComposerSnapshot } from "./follow-up-restore";
import {
  createExistingFileDraft,
  createImageAttachmentDraft,
  focusPromptAttachmentPreviewTrigger,
  type ImageAttachmentSeed,
  PromptAttachmentAtom,
  type PromptAttachmentDraft,
} from "./ImageAttachmentControl";
import { ImportChipsRow } from "./ImportChipsRow";
import { ImportMenu } from "./ImportMenu";
import { PromptAttachmentPreviewDialog, type PromptAttachmentPreviewTarget } from "./PromptAttachmentPreviewDialog";
import { PromptAttachmentStatusAnnouncer } from "./PromptAttachmentStatusAnnouncer";
import {
  CHAT_COMPOSER_HEIGHT_CLASS,
  MOBILE_COMPOSER_EDITOR_MAX_HEIGHT_CLASS,
  PromptComposerEditor,
  type PromptComposerEditorHandle,
} from "./PromptComposerEditor";
import { ATTACHMENT_LIMIT_MESSAGE, MAX_PROMPT_ATTACHMENTS } from "./prompt-attachments";
import {
  consumePromptDocumentSkillSlashTokens,
  createPromptDocument,
  insertPromptDocumentAtoms,
  type PromptDocumentSelection,
  remapPromptDocumentText,
  replacePromptDocumentRange,
  trimPromptDocument,
} from "./prompt-document";
import { hasPromptSubmitPayload, isTurnNotStartedConflict } from "./prompt-submit";
import { type QueuedPrompt, QueuedPromptsList } from "./QueuedPromptsList";
import { SKILL_SLASH_LISTBOX_ID, SkillSlashMenu, slashMenuOptionId } from "./SkillSlashMenu";
import { useComposerDraft } from "./use-composer-draft";
import { useComposerMentions } from "./use-composer-mentions";
import { useComposerPaste } from "./use-composer-paste";
import {
  MAX_SELECTED_PROMPT_SKILLS,
  SELECTED_PROMPT_SKILLS_LIMIT_MESSAGE,
  useComposerSkills,
} from "./use-composer-skills";
import { buildExploreSubmissionPayload, useExploreAttachments } from "./use-explore-attachments";
import { useImportPicker } from "./use-import-picker";
import { usePromptAttachmentUploads } from "./use-prompt-attachment-uploads";
import { useComposerAttachmentKey, usePromptAttachments } from "./use-prompt-attachments";
import { type ServerQueuedPrompt, useServerQueuedPrompts } from "./use-server-queued-prompts";
import { VoiceEqualizer } from "./VoiceEqualizer";
import { VoicePromptControl } from "./VoicePromptControl";

/**
 * v2 chat-style prompt bar.
 *
 * One input → POST /agent/message → 202 + sessionId. When a turn is
 * running, submissions stay as editable local queued prompts above the input
 * and dispatch one-at-a-time after the current turn leaves `running`.
 *
 * Submit semantics:
 *   - Enter         — send (default)
 *   - Shift+Enter   — newline
 *   - empty / whitespace — no-op (matches v1 PromptBar)
 *
 * Errors (404 task, 409 busy session) surface inline; the parent should
 * present whatever toast it normally uses. We keep this component free
 * of toast-store coupling so it's trivially renderable in tests.
 */

export interface AgentPromptBarProps {
  taskId?: string;
  projectId?: string | null;
  provider?: AgentProvider;
  model: AgentModelId;
  favoriteModel?: AgentModelId;
  imageModel?: ImageModelId;
  videoModel?: VideoModelId;
  reasoning?: AgentReasoningEffort;
  reasoningEffort?: AgentReasoningEffort;
  onModelChange: (model: AgentModelId) => void;
  onFavoriteModelChange?: (model: AgentModelId) => void;
  onReasoningChange?: (effort: AgentReasoningEffort) => void;
  onReasoningEffortChange?: (effort: AgentReasoningEffort) => void;
  /** Locate a staged comment from its composer chip — opens the preview pane if
   *  closed and anchors to the pin. Omitted on surfaces without a preview. */
  onLocateComment?: (commentId: string) => void;
  /** Fires with the new (sessionId, messageId) so the parent can wire
   *  the AgentSessionProvider to the right session. */
  onSent?: (result: turnSubmission.AgentPromptSentResult) => void;
  onTurnSubmissionStateChange?: turnSubmission.TurnSubmissionStateChange;
  /** Optional submit override for surfaces that create the task at submit time. */
  onSubmitPrompt?: (input: {
    content: string;
    skillIds: string[];
    skillPlacements: Array<{ skillId: string; versionId?: string; insertAt: number }>;
    appIds?: string[];
    attachments: PromptAttachment[];
  }) => Promise<{ sessionId: string; messageId: string; queued: boolean }>;
  /**
   * While set, a send answers the task's brief instead of starting a turn
   * (#4468): the words go to this callback, never to the agent. A throw keeps
   * the words in the composer.
   */
  onAnswerPrompt?: (text: string) => Promise<void>;
  /** Reports a rejected task mutation to the task-level access-loss owner. */
  onAccessLoss?: TaskConversationAccessLossHandler;
  /** When true, the textarea is disabled by the parent. */
  disabled?: boolean;
  running?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  contextStats?: ContextWindowStats | null;
  loadedSkills?: readonly SessionSkill[];
  sessionSpendUsd?: number | null;
  /** Manual conversation compaction — surfaced inside the context-window popover. */
  onCompact?: () => void;
  compacting?: boolean;
  imageAttachmentSeed?: ImageAttachmentSeed | null;
  /** Artifact bundle/file visible in preview when this prompt is submitted. */
  artifactContext?: SendMessageArtifactContext | null;
  /** Video Studio selection (project + node + take) attached to every send while set. */
  videoContext?: SendMessageVideoContext | null;
  /**
   * Optional pre-send barrier for canvas-backed prompts. The task workspace can
   * flush pending graph edits and return the revision-pinned context that this
   * exact turn must retain, including while it waits in the local queue.
   */
  prepareVideoContext?: () => Promise<SendMessageVideoContext | null>;
  /** Override the placeholder copy. */
  placeholder?: string;
  idleSubmitLabel?: string;
}

function placementToSkillId(
  placement: ConsumedSkillPlacement,
  skills: readonly Skill[],
): { skillId: string; versionId?: string; insertAt: number } | null {
  const skill = skills.find((item) => item.slug === placement.slug);
  return skill
    ? {
        skillId: skill.id,
        ...(skill.latestVersionId ? { versionId: skill.latestVersionId } : {}),
        insertAt: placement.insertAt,
      }
    : null;
}

function dedupeSkillPlacements(
  placements: readonly { skillId: string; versionId?: string; insertAt: number }[],
  maxIndex: number,
): Array<{ skillId: string; versionId?: string; insertAt: number }> {
  const seen = new Set<string>();
  const out: Array<{ skillId: string; versionId?: string; insertAt: number }> = [];
  for (const placement of placements) {
    if (seen.has(placement.skillId)) continue;
    seen.add(placement.skillId);
    out.push({
      skillId: placement.skillId,
      ...(placement.versionId ? { versionId: placement.versionId } : {}),
      insertAt: Math.max(0, Math.min(placement.insertAt, maxIndex)),
    });
  }
  return out;
}

export function AgentPromptBar({
  taskId,
  projectId = null,
  provider,
  model,
  favoriteModel = model,
  imageModel,
  videoModel,
  reasoning,
  reasoningEffort,
  onModelChange,
  onFavoriteModelChange,
  onReasoningChange,
  onReasoningEffortChange,
  onLocateComment,
  onSent,
  onTurnSubmissionStateChange,
  onSubmitPrompt,
  onAnswerPrompt,
  onAccessLoss,
  disabled = false,
  running = false,
  stopping = false,
  onStop,
  contextStats,
  loadedSkills = [],
  sessionSpendUsd,
  onCompact,
  compacting,
  imageAttachmentSeed = null,
  artifactContext = null,
  videoContext = null,
  prepareVideoContext,
  placeholder = "Tell the agent what to build…",
  idleSubmitLabel = "Send",
}: AgentPromptBarProps): ReactElement {
  // The tier this model runs for the saved preference, on a free trial too:
  // the chip, the desktop selector and the send path read the same value.
  const trialPolicy = useTrialModelPolicy();
  const selectedReasoningEffort = trialAgentReasoningEffort(
    trialPolicy,
    model,
    reasoning ?? reasoningEffort ?? DEFAULT_REASONING,
  );
  const selectedProvider = provider ?? modelToProvider(model);
  const pendingAttachmentSelectionRef = useRef<PromptDocumentSelection | null>(null);
  const attachmentKey = useComposerAttachmentKey(taskId);
  const { promptDocument, promptDocumentRef, setPromptDocument, mentions, mentionsRef, setMentions } = useComposerDraft(
    taskId,
    () => {
      pendingAttachmentSelectionRef.current = null;
    },
    attachmentKey,
  );
  const value = promptDocument.text;
  const setValue = useCallback(
    (update: SetStateAction<string>) => {
      setPromptDocument((current) => {
        const nextText = typeof update === "function" ? update(current.text) : update;
        return remapPromptDocumentText(current, nextText, (insertAt) =>
          adjustInsertionIndexForTextEdit(current.text, nextText, insertAt),
        );
      });
    },
    [setPromptDocument],
  );
  const [dragActive, setDragActive] = useState(false);
  const [sending, setSending] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceAnalyser, setVoiceAnalyser] = useState<AnalyserNode | null>(null);
  const [pendingVoiceStart, setPendingVoiceStart] = useState(false);
  const [settingsCardOpen, setSettingsCardOpen] = useState(false);
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handlePromptAttachmentLimit = useCallback(() => {
    setError(ATTACHMENT_LIMIT_MESSAGE);
  }, []);
  const { promptAttachments, promptAttachmentById, appendPromptAttachments, setPromptAttachments } =
    usePromptAttachments(MAX_PROMPT_ATTACHMENTS, handlePromptAttachmentLimit, attachmentKey);
  const {
    uploadStates: promptAttachmentUploadStates,
    uploadedAttachments,
    uploading: promptAttachmentsUploading,
    uploadError: promptAttachmentUploadError,
    retryUpload: retryPromptAttachmentUpload,
    discardUpload: discardPromptAttachmentUpload,
    hasDeferredUploads,
    prepareDeferredUploads,
  } = usePromptAttachmentUploads(projectId, promptAttachments, attachmentKey);
  const [queuedPrompts, setQueuedPrompts] = useState<QueuedPrompt[]>([]);
  const [sendingQueuedId, setSendingQueuedId] = useState<string | null>(null);
  const [awaitingRunningAfterQueuedSend, setAwaitingRunningAfterQueuedSend] = useState(false);
  const queuedDispatchingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const editorRef = useRef<PromptComposerEditorHandle | null>(null);
  const {
    projectSkills,
    selectedSkills,
    selectedApps,
    slashToken,
    setSlashToken,
    slashSuggestions,
    slashNavigation,
    openSkillId,
    setOpenSkillId,
    skillTextPreviews,
    selectSlashItem,
    removeSkill,
    removeApp,
    clearComposerSelection,
    restoreComposerSelection,
    unavailableSelectedAppError,
    loadSkillTextPreview,
    refreshSlashToken,
    remapSelectedInsertAt,
    onSlashKeyDown,
  } = useComposerSkills({ projectId, taskId, value, setValue, editorRef });
  const handleReasoningEffortChange = useCallback(
    (effort: AgentReasoningEffort) => {
      onReasoningChange?.(effort);
      onReasoningEffortChange?.(effort);
    },
    [onReasoningChange, onReasoningEffortChange],
  );
  const composerMentions = useComposerMentions({
    value,
    setValue,
    editorRef,
    mentions,
    setMentions,
  });
  const {
    menuOpen: mentionMenuOpen,
    closeMenu: closeMentionMenu,
    refreshMentionTokens,
    serializeMentions,
    clearMentions,
    restoreMentions,
    onMentionKeyDown,
  } = composerMentions;
  const {
    attachments: exploreAttachments,
    remove: removeExploreAttachment,
    clear: clearExploreAttachments,
    blockingReason: exploreBlockingReason,
  } = useExploreAttachments();
  const restoreCancelledFollowUps = useCallback(
    (prompts: readonly ServerQueuedPrompt[]) => {
      const current = {
        document: promptDocumentRef.current,
        selection: { skills: selectedSkills, apps: selectedApps },
      };
      const restored = composerWithCancelledFollowUps(current, prompts, appendPromptAttachments, mentionsRef.current);
      setMentions(restored.mentions);
      setPromptDocument(restored.document);
      restoreComposerSelection(restored.selection);
    },
    [
      appendPromptAttachments,
      mentionsRef,
      promptDocumentRef,
      restoreComposerSelection,
      selectedApps,
      selectedSkills,
      setMentions,
      setPromptDocument,
    ],
  );
  const { serverQueuedPrompts, addServerQueuedPrompt, trackFollowUpSend, stop, waitingToStop } = useServerQueuedPrompts(
    taskId,
    stopping,
    restoreCancelledFollowUps,
    onStop,
  );
  const [previewTarget, setPreviewTarget] = useState<PromptAttachmentPreviewTarget | null>(null);
  const [annotatingId, setAnnotatingId] = useState<string | null>(null);
  const promptFileInputRef = useRef<HTMLInputElement | null>(null);
  const lastImageAttachmentSeedRef = useRef<string | null>(null);
  const importKey = taskId ?? projectId ?? "new-task";
  const hasChips = useChipsForKey(importKey).length > 0;
  const importPicker = useImportPicker(importKey);
  const insertAttachmentDrafts = useCallback(
    (incoming: PromptAttachmentDraft[], selection?: PromptDocumentSelection): void => {
      if (incoming.length === 0) return;
      const accepted = appendPromptAttachments(incoming);
      if (accepted.length === 0) return;
      const currentDocument = promptDocumentRef.current;
      const insertion = pendingAttachmentSelectionRef.current ??
        selection ??
        editorRef.current?.getSelection() ?? {
          start: currentDocument.text.length,
          end: currentDocument.text.length,
        };
      const edit = insertPromptDocumentAtoms(
        currentDocument,
        insertion,
        accepted.map((draft) => draft.id),
      );
      setPromptDocument(edit.document);
      const nextSelection: PromptDocumentSelection = {
        start: edit.caret.insertAt,
        end: edit.caret.insertAt,
        ...(edit.caret.afterAtomId ? { afterAtomId: edit.caret.afterAtomId } : {}),
      };
      pendingAttachmentSelectionRef.current = nextSelection;
      window.requestAnimationFrame(() => {
        editorRef.current?.focus(nextSelection);
        if (pendingAttachmentSelectionRef.current === nextSelection) {
          pendingAttachmentSelectionRef.current = null;
        }
      });
    },
    [appendPromptAttachments, promptDocumentRef, setPromptDocument],
  );

  // §71 option E: consume a one-shot composer prefill requested by the visual
  // editor's "Ask the agent" action (text it couldn't edit directly). Append to
  // any existing draft rather than clobbering it, then focus.
  const pendingPrefill = useComposerPrefillStore((s) => (taskId ? s.pending[taskId] : undefined));
  const consumePrefill = useComposerPrefillStore((s) => s.consumePrefill);
  useEffect(() => {
    if (!taskId || !pendingPrefill) return;
    const text = consumePrefill(taskId);
    if (!text) return;
    setValue((prev) => (prev.trim() ? `${prev}\n${text}` : text));
    window.requestAnimationFrame(() => editorRef.current?.focus());
  }, [taskId, pendingPrefill, consumePrefill, setValue]);
  // Comments tagged into the composer via "Add to message" ride along with the
  // prompt as a single send-to-AI turn (only ever set for a live task).
  const stagedCommentIds = useCommentStore((s) => (taskId ? s.staged[taskId] : undefined));
  const clearStaged = useCommentStore((s) => s.clearStaged);
  const hasStagedComments = (stagedCommentIds?.length ?? 0) > 0;
  useAppUpdateBlocker(
    value.trim().length > 0 ||
      promptDocument.atoms.length > 0 ||
      selectedSkills.length + selectedApps.length > 0 ||
      slashToken !== null ||
      mentionMenuOpen ||
      promptAttachments.length > 0 ||
      hasChips ||
      hasStagedComments ||
      sending ||
      voiceBusy ||
      promptAttachmentsUploading ||
      queuedPrompts.length > 0 ||
      sendingQueuedId !== null ||
      awaitingRunningAfterQueuedSend ||
      previewTarget !== null ||
      annotatingId !== null,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!imageAttachmentSeed || imageAttachmentSeed.id === lastImageAttachmentSeedRef.current) return;
    lastImageAttachmentSeedRef.current = imageAttachmentSeed.id;
    if (promptAttachmentById[imageAttachmentSeed.id]) return; // The chat kept it from an earlier mount.
    insertAttachmentDrafts([
      {
        id: imageAttachmentSeed.id,
        file: imageAttachmentSeed.file,
        previewUrl: URL.createObjectURL(imageAttachmentSeed.file),
        maskFile: imageAttachmentSeed.maskFile ?? null,
      },
    ]);
    window.requestAnimationFrame(() => editorRef.current?.focus());
  }, [imageAttachmentSeed, insertAttachmentDrafts, promptAttachmentById]);

  // "Edit with AI" handoff: drain any project files queued from the file
  // preview modal for THIS project and attach them as existing-file chips
  // (no re-upload). Works for the live composer AND a freshly-created chat
  // that mounts with the same projectId after navigation.
  const pendingComposerAttachments = useComposerAttachmentStore((s) => s.pending);
  const consumeComposerAttachments = useComposerAttachmentStore((s) => s.consume);
  useEffect(() => {
    if (!projectId) return;
    const mine = pendingComposerAttachments.filter((p) => p.projectId === projectId);
    if (mine.length === 0) return;
    insertAttachmentDrafts(
      mine.map((p) =>
        createExistingFileDraft({
          id: p.key,
          fileId: p.fileId,
          name: p.name,
          mimeType: p.mimeType,
          isImage: p.isImage,
        }),
      ),
    );
    consumeComposerAttachments(mine.map((p) => p.key));
    window.requestAnimationFrame(() => editorRef.current?.focus());
  }, [consumeComposerAttachments, insertAttachmentDrafts, pendingComposerAttachments, projectId]);

  useEffect(() => {
    if (running && awaitingRunningAfterQueuedSend) setAwaitingRunningAfterQueuedSend(false);
  }, [running, awaitingRunningAfterQueuedSend]);

  const refreshComposerTokens = useCallback(
    (nextValue: string, cursor: number | null) => {
      refreshSlashToken(nextValue, cursor);
      refreshMentionTokens(nextValue, cursor);
    },
    [refreshMentionTokens, refreshSlashToken],
  );

  const sendText = useCallback(
    async (
      text: string,
      skillIds: string[],
      skillPlacements: Array<{ skillId: string; versionId?: string; insertAt: number }>,
      appIds: string[],
      attachments: PromptAttachment[],
      videoContextForSend: SendMessageVideoContext | null,
      artifactContextForSend: SendMessageArtifactContext | null,
      idempotencyKey: string,
      composer?: FollowUpComposerSnapshot,
    ): Promise<{ queued: boolean; messageId: string }> => {
      // Brand URLs in the prompt are scraped by the agent itself at run start
      // (see worker-engine buildWorkspacePrompt) — no blocking pre-run import.
      const sentAtMs = Date.now();
      const res = await turnSubmission.trackTurnSubmission(sentAtMs, onTurnSubmissionStateChange, () =>
        runTaskConversationMutation(
          () =>
            onSubmitPrompt
              ? onSubmitPrompt({
                  content: text,
                  skillIds,
                  skillPlacements,
                  ...(appIds.length > 0 ? { appIds } : {}),
                  attachments,
                })
              : taskId
                ? sendMessageReportingFiles(
                    {
                      taskId,
                      content: text,
                      provider: selectedProvider,
                      model,
                      reasoningEffort: selectedReasoningEffort,
                      ...(imageModel ? { imageModel } : {}),
                      ...(videoContextForSend && videoModel ? { videoModel } : {}),
                      skillIds,
                      skillPlacements,
                      ...(appIds.length > 0 ? { appIds } : {}),
                      attachments,
                      ...(videoContextForSend ? { videoContext: videoContextForSend } : {}),
                      ...(artifactContextForSend ? { artifactContext: artifactContextForSend } : {}),
                    },
                    { idempotencyKey },
                  )
                : Promise.resolve(null),
          onAccessLoss,
        ),
      );
      onSent?.({
        sessionId: res.sessionId,
        messageId: res.messageId,
        content: text,
        queued: res.queued,
        attachments,
        idempotencyKey,
        sentAtMs,
      });
      if (res.queued) addServerQueuedPrompt({ id: res.messageId, content: text, ...(composer ? { composer } : {}) });
      return { queued: res.queued, messageId: res.messageId };
    },
    [
      addServerQueuedPrompt,
      taskId,
      selectedProvider,
      model,
      imageModel,
      videoModel,
      selectedReasoningEffort,
      onSent,
      onTurnSubmissionStateChange,
      onSubmitPrompt,
      onAccessLoss,
    ],
  );

  const sendStagedComments = useCallback(
    async (queuedTaskId: string, commentIds: string[], text: string, clearAfterSend = true): Promise<void> => {
      const res = await runTaskConversationMutation(
        () =>
          sendCommentsToAI(queuedTaskId, commentIds, {
            provider: selectedProvider,
            ...(text ? { message: text } : {}),
          }),
        onAccessLoss,
      );
      if (clearAfterSend) clearStaged(queuedTaskId);
      onSent?.({ sessionId: res.sessionId, messageId: res.messageId, content: text, queued: false, attachments: [] });
    },
    [selectedProvider, clearStaged, onSent, onAccessLoss],
  );

  useEffect(() => {
    if (
      running ||
      disabled ||
      queuedDispatchingRef.current ||
      awaitingRunningAfterQueuedSend ||
      queuedPrompts.length === 0
    ) {
      return;
    }
    const next = queuedPrompts[0];
    if (!next) return;
    const text = next.content;
    if (!next.stagedCommentIds && !hasPromptSubmitPayload(text, next.attachments.length)) {
      setQueuedPrompts((items) => items.filter((item) => item.id !== next.id));
      return;
    }

    queuedDispatchingRef.current = true;
    setSending(true);
    setSendingQueuedId(next.id);
    setError(null);
    const send = next.stagedCommentIds
      ? next.stagedCommentTaskId
        ? sendStagedComments(next.stagedCommentTaskId, next.stagedCommentIds, text, false)
        : Promise.reject(new Error("Queued staged comments are missing a task."))
      : sendText(
          text,
          next.skillIds,
          next.skillPlacements,
          next.appIds,
          next.attachments,
          next.videoContext,
          next.artifactContext,
          next.id,
        );
    void send
      .then(() => {
        if (!mountedRef.current) return;
        setQueuedPrompts((items) => items.filter((item) => item.id !== next.id));
        setAwaitingRunningAfterQueuedSend(true);
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        queuedDispatchingRef.current = false;
        if (!mountedRef.current) return;
        setSending(false);
        setSendingQueuedId(null);
      });
  }, [running, disabled, awaitingRunningAfterQueuedSend, queuedPrompts, sendText, sendStagedComments]);

  const clearPromptAttachments = useCallback((): void => {
    setPromptAttachments([]);
    setPromptDocument((current) => ({ ...current, atoms: [] }));
  }, [setPromptAttachments, setPromptDocument]);

  const removePromptAttachmentRecords = useCallback(
    (ids: readonly string[]): void => {
      if (ids.length === 0) return;
      const removedIds = new Set(ids);
      for (const id of ids) void discardPromptAttachmentUpload(id);
      setPromptAttachments((current) => current.filter((draft) => !removedIds.has(draft.id)));
      setPromptDocument((current) => ({
        ...current,
        atoms: current.atoms.filter((atom) => !removedIds.has(atom.id)),
      }));
      setPreviewTarget((current) => (current && removedIds.has(current.id) ? null : current));
      setAnnotatingId((current) => (current && removedIds.has(current) ? null : current));
    },
    [discardPromptAttachmentUpload, setPromptAttachments, setPromptDocument],
  );

  const removePromptAttachment = useCallback(
    (id: string): void => {
      const removedAt = promptDocument.atoms.find((atom) => atom.id === id)?.insertAt ?? promptDocument.text.length;
      editorRef.current?.focusAfterDocumentChange({ start: removedAt, end: removedAt });
      removePromptAttachmentRecords([id]);
    },
    [promptDocument.atoms, promptDocument.text.length, removePromptAttachmentRecords],
  );

  const setPromptAttachmentMask = useCallback(
    (id: string, maskFile: File | null): void => {
      setPromptAttachments((current) =>
        current.map((draft) => (draft.id === id ? { ...draft, maskFile, revision: (draft.revision ?? 0) + 1 } : draft)),
      );
    },
    [setPromptAttachments],
  );

  const inputDisabled = disabled || sending || voiceBusy;
  /**
   * What the composer itself gets, and deliberately not `inputDisabled`.
   *
   * `locked` already blocks every editor interaction while a send is in flight
   * — same aria-disabled, same non-editable root, same guarded handlers — and
   * exists precisely so a busy composer is not painted as a refused one.
   * Passing `sending` through `disabled` as well added only the refused paint:
   * `cursor-not-allowed` flashing under the pointer that just clicked send.
   */
  const composerDisabled = disabled || voiceBusy;
  const composerPaste = useComposerPaste({ attachments: promptAttachments, insert: insertAttachmentDrafts });
  // Single entry point for adding files (drop / picker / paste). Clamps to the
  // backend limit and surfaces a clear message instead of a failed send.
  const addAttachmentFiles = useCallback(
    (incoming: File[], selection?: PromptDocumentSelection): void => {
      dragDepthRef.current = 0;
      setDragActive(false);
      if (incoming.length === 0) return;
      insertAttachmentDrafts(
        incoming.map((file) => createImageAttachmentDraft(file)),
        selection,
      );
      setError(null);
    },
    [insertAttachmentDrafts],
  );

  const handlePromptFilesSelected = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      event.target.value = "";
      if (files.length === 0) return;
      addAttachmentFiles(files);
      window.requestAnimationFrame(() => editorRef.current?.focus());
    },
    [addAttachmentFiles],
  );

  const handleFileDragEnter = useCallback(
    (event: DragEvent<HTMLFormElement>) => {
      if (inputDisabled || !isFileDrag(event.dataTransfer.types)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      dragDepthRef.current = nextDragDepth(dragDepthRef.current, "enter");
      setDragActive(true);
    },
    [inputDisabled],
  );

  const handleFileDragOver = useCallback(
    (event: DragEvent<HTMLFormElement>) => {
      if (inputDisabled || !isFileDrag(event.dataTransfer.types)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "copy";
      setDragActive(true);
    },
    [inputDisabled],
  );

  const handleFileDragLeave = useCallback((event: DragEvent<HTMLFormElement>) => {
    if (!isFileDrag(event.dataTransfer.types)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = nextDragDepth(dragDepthRef.current, "leave");
    if (dragDepthRef.current === 0) setDragActive(false);
  }, []);

  const handleFileDrop = useCallback(
    (event: DragEvent<HTMLFormElement>) => {
      const files = droppableFiles({
        disabled: inputDisabled,
        types: event.dataTransfer.types,
        files: event.dataTransfer.files,
      });
      if (files === null) return;
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (files.length === 0) return;
      addAttachmentFiles(files);
      window.requestAnimationFrame(() => editorRef.current?.focus());
    },
    [inputDisabled, addAttachmentFiles],
  );

  const submit = useCallback(async (): Promise<void> => {
    const consumed = consumeSkillSlashTokens(
      value,
      projectSkills.map((skill) => skill.slug),
    );
    const submittedDocument = trimPromptDocument(
      consumePromptDocumentSkillSlashTokens(
        promptDocument,
        projectSkills.map((skill) => skill.slug),
      ).document,
    );
    const selectedBySlug = new Set(consumed.slugs);
    const inlineSkills = projectSkills.filter((skill) => selectedBySlug.has(skill.slug));
    const skillsForTurn = selectedSkills.map((item) => item.skill);
    for (const skill of inlineSkills) {
      if (!skillsForTurn.some((item) => item.id === skill.id)) skillsForTurn.push(skill);
    }
    const baseSkillIds = skillsForTurn.map((skill) => skill.id);
    const baseAppIds = selectedApps.map((app) => app.installationId);
    // Staged comments send this text as their message; mentions serialize here too.
    const baseText = serializeMentions(submittedDocument.text).text;
    if (sending || disabled || voiceBusy) return;

    // The brief holds the task's first message: the words answer it, no turn starts.
    if (onAnswerPrompt) {
      const draft = { document: promptDocument, mentions: composerMentions.mentions };
      return submitBriefAnswer({
        text: baseText,
        hasFiles: submittedDocument.atoms.length > 0 || promptAttachments.length > 0,
        answer: onAnswerPrompt,
        composer: {
          snapshot: () => draft,
          clear: () => {
            setPromptDocument(createPromptDocument());
            setSlashToken(null);
            clearMentions();
          },
          restore: (saved) => {
            setPromptDocument(saved.document);
            restoreMentions(saved.mentions);
          },
          setSending,
          setError,
          focus: () => window.requestAnimationFrame(() => editorRef.current?.focus()),
        },
      });
    }

    if (taskId && stagedCommentIds && stagedCommentIds.length > 0) {
      const stagedSnapshot = [...stagedCommentIds];
      if (running) {
        setQueuedPrompts((items) => [
          ...items,
          {
            id: uuid(),
            content: baseText,
            skillIds: [],
            skillPlacements: [],
            appIds: [],
            attachments: [],
            artifactContext: artifactContext ? { ...artifactContext } : null,
            videoContext: videoContext ? { ...videoContext } : null,
            stagedCommentIds: stagedSnapshot,
            stagedCommentTaskId: taskId,
          },
        ]);
        clearStaged(taskId);
        setError(null);
        setValue("");
        clearComposerSelection();
        clearPromptAttachments();
        setSlashToken(null);
        clearMentions();
        return;
      }
      const prevValue = value;
      const prevMentions = composerMentions.mentions;
      setSending(true);
      setError(null);
      setValue("");
      clearComposerSelection();
      setSlashToken(null);
      clearMentions();
      try {
        await sendStagedComments(taskId, stagedSnapshot, baseText);
      } catch (err) {
        setValue(prevValue);
        restoreMentions(prevMentions);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSending(false);
      }
      return;
    }
    if (exploreBlockingReason) {
      setError(exploreBlockingReason);
      return;
    }
    if (unavailableSelectedAppError) {
      setError(unavailableSelectedAppError);
      return;
    }
    const inlinePlacements = consumed.placements
      .map((placement) => placementToSkillId(placement, inlineSkills))
      .filter(
        (placement): placement is { skillId: string; versionId?: string; insertAt: number } => placement !== null,
      );
    const selectedPlacements = selectedSkills.map((item) => ({
      skillId: item.skill.id,
      ...(item.skill.latestVersionId ? { versionId: item.skill.latestVersionId } : {}),
      insertAt: mapIndexAfterConsumingSkillSlashTokens(
        value,
        projectSkills.map((skill) => skill.slug),
        item.insertAt,
      ),
    }));
    const baseSkillPlacements = dedupeSkillPlacements(
      [...selectedPlacements, ...inlinePlacements],
      submittedDocument.text.length,
    );
    const explorePayload = buildExploreSubmissionPayload({
      text: submittedDocument.text,
      attachments: exploreAttachments,
      skillIds: baseSkillIds,
      skillPlacements: baseSkillPlacements,
      appIds: baseAppIds,
    });
    // Picked `@Name` mentions become wire tokens on every send path; placements
    // shift with the longer text so chips stay where the user put them.
    const mentionSerialization = serializeMentions(explorePayload.text);
    const { skillIds, appIds } = explorePayload;
    const text = mentionSerialization.text;
    const skillPlacements = explorePayload.skillPlacements.map((placement) => ({
      ...placement,
      insertAt: mentionSerialization.mapIndex(placement.insertAt),
    }));
    if (skillIds.length + appIds.length > MAX_SELECTED_PROMPT_SKILLS) {
      setError(SELECTED_PROMPT_SKILLS_LIMIT_MESSAGE);
      return;
    }
    if (promptAttachmentsUploading) return;
    if (!hasPromptSubmitPayload(text, submittedDocument.atoms.length + exploreAttachments.length)) return;

    setSending(true);
    setError(null);
    let resolvedUploads: PromptAttachment[];
    try {
      resolvedUploads = hasDeferredUploads ? await prepareDeferredUploads() : (uploadedAttachments ?? []);
      if (resolvedUploads.length !== promptAttachments.length) {
        throw new Error(promptAttachmentUploadError ?? "Wait for attachments to finish uploading.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
      return;
    }
    const uploadById = new Map(promptAttachments.map((draft, index) => [draft.id, resolvedUploads[index]] as const));
    const attachments: PromptAttachment[] = [];
    for (const atom of submittedDocument.atoms) {
      const attachment = uploadById.get(atom.id);
      if (!attachment) {
        setError(`Attachment ${atom.id} could not be joined to its upload.`);
        setSending(false);
        return;
      }
      attachments.push({ ...attachment, insertAt: mentionSerialization.mapIndex(atom.insertAt) });
    }
    let videoContextForTurn: SendMessageVideoContext | null;
    try {
      const resolvedVideoContext = prepareVideoContext ? await prepareVideoContext() : videoContext;
      videoContextForTurn = resolvedVideoContext ? { ...resolvedVideoContext } : null;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSending(false);
      return;
    }

    const prevDocument = promptDocument;
    const prevSelection = { skills: selectedSkills, apps: selectedApps };
    const prevMentions = composerMentions.mentions;
    setPromptDocument(createPromptDocument());
    clearComposerSelection();
    setSlashToken(null);
    clearMentions();
    const queueOnThisScreen = (): void => {
      setQueuedPrompts((items) => [
        ...items,
        {
          id: secureUuid(),
          content: text,
          skillIds,
          skillPlacements,
          appIds,
          attachments,
          artifactContext: artifactContext ? { ...artifactContext } : null,
          videoContext: videoContextForTurn,
        },
      ]);
      setError(null);
      clearPromptAttachments();
      clearExploreAttachments();
    };
    // A message this screen still holds goes first, so a later one waits behind it.
    if (running && queuedPrompts.length > 0) {
      queueOnThisScreen();
      setSending(false);
      return;
    }
    const send = sendText(
      text,
      skillIds,
      skillPlacements,
      appIds,
      attachments,
      videoContextForTurn,
      artifactContext ? { ...artifactContext } : null,
      secureUuid(),
      { document: prevDocument, selection: prevSelection, attachments: promptAttachments, mentions: prevMentions },
    );
    if (running) trackFollowUpSend(send);
    try {
      await send;
      clearPromptAttachments();
      clearExploreAttachments();
    } catch (err) {
      if (running && isTurnNotStartedConflict(err)) {
        // The current turn has not started yet, so the server cannot hold a
        // follow-up; this screen sends it once that turn ends.
        queueOnThisScreen();
        return;
      }
      setPromptDocument(prevDocument);
      restoreComposerSelection(prevSelection);
      restoreMentions(prevMentions);
      setError(err instanceof Error ? err.message : String(err));
      window.requestAnimationFrame(() => editorRef.current?.focus());
    } finally {
      setSending(false);
    }
  }, [
    value,
    promptDocument,
    promptAttachments,
    projectSkills,
    selectedSkills,
    selectedApps,
    exploreAttachments,
    exploreBlockingReason,
    clearExploreAttachments,
    clearComposerSelection,
    restoreComposerSelection,
    unavailableSelectedAppError,
    sending,
    disabled,
    voiceBusy,
    promptAttachmentsUploading,
    promptAttachmentUploadError,
    uploadedAttachments,
    hasDeferredUploads,
    prepareDeferredUploads,
    running,
    queuedPrompts.length,
    clearPromptAttachments,
    sendText,
    trackFollowUpSend,
    taskId,
    stagedCommentIds,
    clearStaged,
    sendStagedComments,
    onAnswerPrompt,
    artifactContext,
    videoContext,
    prepareVideoContext,
    setValue,
    setPromptDocument,
    setSlashToken,
    serializeMentions,
    clearMentions,
    restoreMentions,
    composerMentions.mentions,
  ]);

  const activeSlashSuggestion = slashSuggestions[slashNavigation.activeIndex];

  const onEditorDocumentChange = useCallback(
    (nextDocument: ReturnType<typeof createPromptDocument>, selection: PromptDocumentSelection) => {
      setPromptDocument(nextDocument);
      remapSelectedInsertAt(value, nextDocument.text);
      refreshComposerTokens(nextDocument.text, selection.end);
    },
    [refreshComposerTokens, remapSelectedInsertAt, value, setPromptDocument],
  );

  const handleVoiceTranscript = useCallback(
    (transcript: string, selection: PromptDocumentSelection): void => {
      const next = insertPromptTranscript(promptDocument.text, transcript, selection.start, selection.end);
      const beforeLength = selection.start;
      const afterLength = promptDocument.text.length - selection.end;
      const replacement = next.value.slice(beforeLength, next.value.length - afterLength);
      const edit = replacePromptDocumentRange(promptDocument, selection, replacement);
      setPromptDocument(edit.document);
      remapSelectedInsertAt(promptDocument.text, edit.document.text);
      setSlashToken(null);
      closeMentionMenu();
      window.requestAnimationFrame(() => editorRef.current?.focus({ start: next.cursor, end: next.cursor }));
    },
    [closeMentionMenu, promptDocument, remapSelectedInsertAt, setPromptDocument, setSlashToken],
  );

  const mobileViewport = useMobileViewport();
  // Only the phone row reads it; on desktop no project in view is looked up for it.
  const newChatSwitchShown = useResponsibilitySwitchShown(mobileViewport ? projectId : null);
  // The settings card and the add sheet live in the phone branch only; a fold or
  // unfold must not leave one latched open to pop back on the next switch.
  useCloseOnShellSwitch(mobileViewport, () => {
    setSettingsCardOpen(false);
    setAddSheetOpen(false);
  });
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (onMentionKeyDown(e)) return;
      if (onSlashKeyDown(e)) return;
      // A phone prompt is often several lines, so Return writes a new line there
      // and Send is a button; a hardware keyboard still sends with ⌘/Ctrl+Enter.
      if (e.key === "Enter" && !e.shiftKey && (!mobileViewport || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void submit();
      }
    },
    [mobileViewport, onMentionKeyDown, onSlashKeyDown, submit],
  );

  const onFormSubmit = useCallback(
    (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      void submit();
    },
    [submit],
  );

  // The queue editor shows `@Name`; its edit is re-serialized with the item's own mentions.
  const updateQueuedPrompt = useCallback((id: string, plainContent: string) => {
    setQueuedPrompts((items) =>
      items.map((item) => {
        if (item.id !== id) return item;
        const content = editComposerMentionText(item.content, plainContent);
        return {
          ...item,
          content,
          skillPlacements: item.skillPlacements.map((placement) => ({
            ...placement,
            insertAt: adjustInsertionIndexForTextEdit(item.content, content, placement.insertAt),
          })),
          attachments: item.attachments.map((attachment) => ({
            ...attachment,
            ...(attachment.insertAt === undefined
              ? {}
              : {
                  insertAt: adjustInsertionIndexForTextEdit(item.content, content, attachment.insertAt),
                }),
          })),
        };
      }),
    );
  }, []);

  const removeQueuedAttachment = useCallback((promptId: string, attachmentIndex: number): void => {
    setQueuedPrompts((items) =>
      items.map((item) =>
        item.id === promptId
          ? {
              ...item,
              attachments: item.attachments.filter((_, index) => index !== attachmentIndex),
            }
          : item,
      ),
    );
  }, []);

  const deleteQueuedPrompt = useCallback((id: string) => {
    setQueuedPrompts((items) => items.filter((item) => item.id !== id));
  }, []);

  const fixedReasoningEffort = getModel(model).fixedReasoningEffort;
  const defaultImageModel = useUserPreferencesStore((s) => s.defaultImageModel);
  const setDefaultImageModel = useUserPreferencesStore((s) => s.setDefaultImageModel);
  const defaultVideoModel = useUserPreferencesStore((s) => s.defaultVideoModel);
  const setDefaultVideoModel = useUserPreferencesStore((s) => s.setDefaultVideoModel);
  const modelToggles = useUserPreferencesStore((s) => s.modelToggles);
  const teamModelAllowlist = useTeamModelAllowlist();
  const mobileModelGroups = useMemo(
    () =>
      agentModelPickerGroups(
        modelToggles ?? DEFAULT_AGENT_MODEL_TOGGLES,
        model,
        teamModelAllowlist,
        trialPolicy?.models ?? null,
      ),
    [model, modelToggles, teamModelAllowlist, trialPolicy],
  );
  const focusComposerEditor = useCallback(() => editorRef.current?.focus(), []);
  const {
    collapsed,
    setCollapsed,
    onFocus: onComposerFocus,
    onBlur: onComposerBlur,
    onPointerDown: onComposerPointerDown,
  } = useMobileComposerCollapse({
    enabled: mobileViewport,
    drawerOpen: settingsCardOpen || addSheetOpen,
    focusEditor: focusComposerEditor,
  });
  const mobileDockRef = useRef<HTMLFormElement>(null);
  const { keyboardOpen } = useMobileComposerDock(mobileViewport, mobileDockRef);
  // The pill is the idle state only: anything already staged for this turn —
  // queued messages, imports, comment chips — has to stay readable.
  const composerCollapsed =
    mobileViewport &&
    collapsed &&
    !voiceBusy &&
    !hasChips &&
    !hasStagedComments &&
    queuedPrompts.length === 0 &&
    serverQueuedPrompts.length === 0 &&
    promptAttachments.length === 0 &&
    exploreAttachments.length === 0;
  const submitBlocked =
    inputDisabled ||
    promptAttachmentsUploading ||
    Boolean(promptAttachmentUploadError) ||
    Boolean(exploreBlockingReason) ||
    (!hasStagedComments && !hasPromptSubmitPayload(value, promptAttachments.length + exploreAttachments.length));

  const queuedCount = serverQueuedPrompts.length + queuedPrompts.length;
  // A failed attachment keeps Send disabled; say why on every viewport, in full.
  const attachmentBlocksSend = !error && Boolean(promptAttachmentUploadError);
  const statusText = composerStatusText(
    error,
    promptAttachmentUploadError,
    promptAttachmentsUploading,
    sendingQueuedId,
    sending,
    running,
    queuedCount,
  );

  const openPromptFilePicker = useCallback(() => promptFileInputRef.current?.click(), []);
  const openAddSheet = useCallback(() => setAddSheetOpen(true), []);
  const expandForVoice = useCallback(() => {
    setCollapsed(false);
    setPendingVoiceStart(true);
  }, [setCollapsed]);
  const consumeVoiceAutoStart = useCallback(() => setPendingVoiceStart(false), []);
  const submitMobilePrompt = useCallback(() => void submit(), [submit]);

  const importMenuNode = useMemo(
    () => (
      <ImportMenu
        onSelectPromptFiles={openPromptFilePicker}
        onSelectCodeFolder={importPicker.pickCodeFolder}
        disabled={inputDisabled}
        triggerLoading={promptAttachmentsUploading}
        triggerIcon="plus"
        placement="top-end"
      />
    ),
    [importPicker.pickCodeFolder, inputDisabled, openPromptFilePicker, promptAttachmentsUploading],
  );

  const pausing = stopping || waitingToStop;
  const pauseButton = useMemo(
    () => (
      // Always reachable while the agent runs — even mid-dictation — so voice
      // recording never hides the only way to pause the agent.
      // Round on every screen: a soft circle in the phone row beside its round Send, Maia's round actions on desktop.
      <AgentPauseButton
        key="stop"
        onStop={stop}
        pausing={pausing}
        disabled={disabled || !onStop}
        shape={mobileViewport ? "row" : "round"}
      />
    ),
    [disabled, mobileViewport, onStop, pausing, stop],
  );

  const editorSurface = (
    <div
      data-testid="agent-prompt-input-surface"
      className={cn(
        "relative flex w-full gap-x-1.5 gap-y-1.5 rounded-sm",
        // The pill's writing area already stands as tall as the pill, and the
        // line it centers sits where the card's first line will: opening ramps
        // the floor and that inset instead of snapping the text to the top a
        // frame before the radius and the fold have moved.
        mobileViewport && MOBILE_COMPOSER_GROW_CLASS,
        // A phone held sideways has ~200px for the transcript once the composer
        // opens; a two-line floor there is space the conversation needs more.
        composerCollapsed
          ? "min-h-12.5 flex-nowrap items-start pt-3"
          : "min-h-16 flex-wrap items-start phone-landscape:min-h-10",
      )}
    >
      {voiceAnalyser ? (
        <VoiceEqualizer
          analyser={voiceAnalyser}
          className="pointer-events-none absolute left-px top-0 z-10 h-full w-[calc(100%-2px)] text-muted-foreground"
        />
      ) : null}
      <ComposerChipRow
        skills={selectedSkills}
        apps={selectedApps}
        explore={exploreAttachments}
        disabled={inputDisabled}
        openSkillId={openSkillId}
        skillTextPreviews={skillTextPreviews}
        onOpenSkillChange={setOpenSkillId}
        onLoadSkillPreview={loadSkillTextPreview}
        onRemoveSkill={removeSkill}
        onRemoveApp={removeApp}
        onRemoveExplore={(attachment) => removeExploreAttachment(attachment.kind, attachment.ref)}
      />
      <PromptComposerEditor
        ref={editorRef}
        document={promptDocument}
        onDocumentChange={onEditorDocumentChange}
        onCutAtoms={removePromptAttachmentRecords}
        renderAtom={(id) => {
          const draft = promptAttachmentById[id];
          if (!draft) return null;
          return (
            <PromptAttachmentAtom
              draft={draft}
              disabled={inputDisabled}
              {...(promptAttachmentUploadStates[id] ? { uploadState: promptAttachmentUploadStates[id] } : {})}
              onRetryUpload={retryPromptAttachmentUpload}
              onRemove={removePromptAttachment}
              onAnnotate={setAnnotatingId}
              onPreview={setPreviewTarget}
            />
          );
        }}
        onPasteFiles={composerPaste.onPasteFiles}
        onDropFiles={addAttachmentFiles}
        onPasteText={composerPaste.onPasteText}
        onDropText={composerPaste.onDropText}
        onKeyDown={onKeyDown}
        {...(mobileViewport ? { enterKeyHint: "enter" as const } : { onSubmit: () => void submit() })}
        onSelectionChange={(selection) => refreshComposerTokens(value, selection.end)}
        placeholder={selectedSkills.length + selectedApps.length > 0 || voiceBusy ? "" : placeholder}
        disabled={composerDisabled}
        locked={sending}
        ariaLabel="Message the agent"
        {...(composerMentions.ariaProps
          ? composerMentions.ariaProps
          : slashToken && activeSlashSuggestion
            ? {
                ariaControls: SKILL_SLASH_LISTBOX_ID,
                ariaActiveDescendant: slashMenuOptionId(activeSlashSuggestion),
              }
            : {})}
        className={cn(
          "w-full flex-1 bg-transparent text-foreground focus:outline-none",
          mobileViewport ? "min-w-0" : "min-w-48",
          composerCollapsed && "truncate whitespace-nowrap",
          selectedSkills.length + selectedApps.length > 0 && "pt-1",
        )}
        heightClassName={
          mobileViewport
            ? composerCollapsed
              ? "min-h-0 max-h-10"
              : voiceBusy
                ? "min-h-[34px] max-h-[34px]"
                : MOBILE_COMPOSER_EDITOR_MAX_HEIGHT_CLASS
            : CHAT_COMPOSER_HEIGHT_CLASS
        }
        {...(composerCollapsed
          ? { placeholderClassName: "top-1/2 -translate-y-1/2 truncate text-muted-foreground/70" }
          : {})}
      />
      <PromptAttachmentStatusAnnouncer drafts={promptAttachments} uploadStates={promptAttachmentUploadStates} />
      <span
        className="sr-only"
        data-testid="prompt-attachment-count"
        data-upload-status={
          promptAttachments[0] ? promptAttachmentUploadStates[promptAttachments[0].id]?.status : undefined
        }
      >
        {promptAttachments.length}
      </span>
    </div>
  );

  const composerForm = (
    <form
      ref={mobileDockRef}
      onSubmit={onFormSubmit}
      onDragEnter={handleFileDragEnter}
      onDragOver={handleFileDragOver}
      onDragLeave={handleFileDragLeave}
      onDrop={handleFileDrop}
      onFocus={mobileViewport ? onComposerFocus : undefined}
      onBlur={mobileViewport ? onComposerBlur : undefined}
      onPointerDown={mobileViewport ? onComposerPointerDown : undefined}
      data-chat-composer
      {...(mobileViewport ? { [MOBILE_COMPOSER_SURFACE_ATTR]: "" } : {})}
      data-keyboard-open={mobileViewport && keyboardOpen ? "" : undefined}
      className={cn(
        // select-none: a quick second click on the toolbar or any empty space would otherwise
        // select the nearest text (the open-preview line below). The editor opts back in.
        // `cn-composer`: the style marker; under Maia (desktop) maia.css gives it the Recents composer's surface.
        "cn-composer relative w-full select-none border border-input transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20",
        mobileViewport ? "bg-background dark:bg-background" : "bg-input/20 dark:bg-input/30",
        mobileViewport ? mobileComposerSurfaceClass(composerCollapsed) : "flex flex-col gap-2 rounded-md p-2.5",
        mobileViewport && !composerCollapsed && "flex flex-col gap-2",
        dragActive && "border-foreground bg-accent-muted/40",
      )}
    >
      <input ref={promptFileInputRef} type="file" multiple className="sr-only" onChange={handlePromptFilesSelected} />
      <input
        ref={importPicker.codeFolderInputRef}
        type="file"
        multiple
        // @ts-expect-error webkitdirectory is widely supported but not in the lib types.
        webkitdirectory=""
        className="sr-only"
        onChange={importPicker.onCodeFolderInputChange}
      />
      {dragActive && (
        <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-md border border-dashed border-foreground bg-app-bg/90 text-sm font-medium text-foreground shadow-soft not-phone:inset-3 not-phone:rounded-lg not-phone:bg-card/90 not-phone:shadow-md">
          Drop files to attach
        </div>
      )}
      <QueuedPromptsList
        serverQueuedPrompts={serverQueuedPrompts}
        queuedPrompts={queuedPrompts}
        disabled={disabled}
        sendingQueuedId={sendingQueuedId}
        onEdit={updateQueuedPrompt}
        onRemoveAttachment={removeQueuedAttachment}
        onDelete={deleteQueuedPrompt}
      />
      {hasChips ? <ImportChipsRow taskKey={importKey} /> : null}
      {taskId ? <CommentChipsRow taskId={taskId} {...(onLocateComment && { onLocate: onLocateComment })} /> : null}
      {mobileViewport ? (
        <MobileComposerLayout
          collapsed={composerCollapsed}
          voiceBusy={voiceBusy}
          submitting={sending}
          disabled={disabled}
          canSubmit={!submitBlocked}
          pendingVoiceStart={pendingVoiceStart}
          projectId={projectId}
          editorRef={editorRef}
          editorNode={editorSurface}
          addButton={
            <MobileComposerAddButton
              busy={promptAttachmentsUploading}
              disabled={inputDisabled}
              expanded={!composerCollapsed}
              onOpen={openAddSheet}
            />
          }
          addDrawer={
            <MobileComposerAddDrawer
              open={addSheetOpen}
              onOpenChange={setAddSheetOpen}
              onAttachFile={openPromptFilePicker}
              onLinkCodeFolder={importPicker.pickCodeFolder}
              onCloseFocus={focusComposerEditor}
            />
          }
          {...(running || sending ? { stopAction: pauseButton } : {})}
          // The Recents composer's row: Add, the settings capsule, then mic and a round Send.
          singleActionRow
          rowTrackRem={newChatRowTrackRem(newChatSwitchShown)}
          addButtonFirst
          minRowScale={NEW_CHAT_ROW_MIN_SCALE}
          onExpandForVoice={expandForVoice}
          onSubmit={submitMobilePrompt}
          onVoiceTranscript={handleVoiceTranscript}
          onVoiceBusyChange={setVoiceBusy}
          onVoiceAnalyserChange={setVoiceAnalyser}
          onVoiceAutoStartConsumed={consumeVoiceAutoStart}
          onVoiceError={setError}
          settingsRow={
            <ComposerSettingsCard
              talentMode={null}
              project={null}
              open={settingsCardOpen}
              onOpenChange={setSettingsCardOpen}
              // Context (and Compact) stays reachable in every state, as the old context sheet was;
              // Model and Effort hold whenever the desktop toolbar's model picker does.
              disabled={false}
              agentSettingsLocked={inputDisabled || running}
              editorRef={editorRef}
              model={model}
              favoriteModel={favoriteModel ?? null}
              defaultImageModel={defaultImageModel}
              defaultVideoModel={defaultVideoModel}
              modelGroups={mobileModelGroups}
              onModelChange={onModelChange}
              onFavoriteModelChange={onFavoriteModelChange ?? onModelChange}
              onDefaultImageModelChange={setDefaultImageModel}
              onDefaultVideoModelChange={setDefaultVideoModel}
              reasoningEffort={selectedReasoningEffort}
              fixedReasoningEffort={fixedReasoningEffort}
              onReasoningEffortChange={handleReasoningEffortChange}
              contextStats={contextStats ?? null}
              loadedSkills={loadedSkills}
              {...(sessionSpendUsd !== undefined ? { sessionSpendUsd } : {})}
              {...(onCompact ? { onCompact } : {})}
              {...(compacting ? { compacting } : {})}
            />
          }
        />
      ) : (
        editorSurface
      )}
      <ComposerStatusLine
        mobile={mobileViewport}
        blocking={attachmentBlocksSend}
        text={statusText}
        error={error ?? promptAttachmentUploadError}
      />
      {annotatingId ? (
        <ImageAnnotationDialog
          open={Boolean(annotatingId)}
          imageUrl={promptAttachments.find((draft) => draft.id === annotatingId)?.previewUrl ?? null}
          sourceName={promptAttachments.find((draft) => draft.id === annotatingId)?.file?.name ?? "image.png"}
          onOpenChange={(open) => {
            if (!open) setAnnotatingId(null);
          }}
          onSave={({ maskFile }) => {
            if (annotatingId) setPromptAttachmentMask(annotatingId, maskFile);
          }}
        />
      ) : null}
      {previewTarget ? (
        <PromptAttachmentPreviewDialog
          target={previewTarget}
          onClose={() => setPreviewTarget(null)}
          onReturnFocus={(id) => focusPromptAttachmentPreviewTrigger(id, () => editorRef.current?.focus())}
        />
      ) : null}
      <ComposerMentionLayer mentions={composerMentions} />
      {slashToken ? (
        <SkillSlashMenu
          items={slashSuggestions}
          activeIndex={slashNavigation.activeIndex}
          onActiveIndexChange={slashNavigation.setActiveIndex}
          onSelect={selectSlashItem}
        />
      ) : null}
      {/* Not merely hidden on a phone: a mounted copy of this toolbar would put
          a second voice control in the tree, and both would own a microphone. */}
      {mobileViewport ? null : (
        <div
          className={cn(
            "@container/prompt-toolbar flex flex-wrap items-center gap-2 text-studio-chat-meta",
            TABLET_TOUCH_TOOLBAR,
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
            <AgentModelSelector
              model={model}
              favoriteModel={favoriteModel}
              reasoningEffort={selectedReasoningEffort}
              onModelChange={onModelChange}
              onFavoriteModelChange={onFavoriteModelChange ?? onModelChange}
              onReasoningEffortChange={handleReasoningEffortChange}
              disabled={inputDisabled || running}
              compact
              showImageModel
              showVideoModel
            />
            {shouldShowContextWindowStats(contextStats) ? (
              <ContextWindowStatsButton
                stats={contextStats}
                loadedSkills={loadedSkills}
                {...(sessionSpendUsd !== undefined ? { sessionSpendUsd } : {})}
                {...(onCompact ? { onCompact } : {})}
                {...(compacting ? { compacting } : {})}
              />
            ) : null}
            <span
              className={cn("min-w-0 flex-1 truncate", error ? "text-error" : "text-text-muted")}
              role={error ? "alert" : undefined}
            >
              {attachmentBlocksSend ? null : statusText}
            </span>
          </div>
          <div data-composer-actions="" className="ml-auto flex shrink-0 items-center gap-2">
            {voiceBusy ? null : importMenuNode}
            <VoicePromptControl
              composerRef={editorRef}
              projectId={projectId}
              onTranscriptAtSelection={handleVoiceTranscript}
              onBusyChange={setVoiceBusy}
              onRecordingChange={setVoiceAnalyser}
              onError={setError}
              disabled={disabled || sending}
            />
            {running || sending ? (
              pauseButton
            ) : voiceBusy ? null : (
              <ChatSendButton key="send" disabled={submitBlocked} label={idleSubmitLabel} />
            )}
          </div>
        </div>
      )}
    </form>
  );

  return <ChatComposerStyleScope maia={!mobileViewport}>{composerForm}</ChatComposerStyleScope>;
}
