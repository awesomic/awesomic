import { ArrowRight } from "lucide-react";
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { AgentModelId, PromptAttachment } from "@/api/agent-session";
import { getProjectDesignMd } from "@/api/design-md";
import { cloneGalleryItem } from "@/api/gallery";
import { createProjectMessage, type Project } from "@/api/projects";
import { TrialDailyUsedNotice } from "@/components/billing/TrialDailyUsedNotice";
import { HomeImportDialog, HomeImportStatus, useHomeImport } from "@/components/home/home-import";
import { ArrowRight02Icon } from "@/components/maia/hugeicons";
import { HumanUnavailableNotice } from "@/components/project/human-unavailable-notice";
import { type ProjectCreateInput, ProjectCreatePanel } from "@/components/project/ProjectCreatePanel";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import { TalentSendGuidance } from "@/components/project/talent-send-guidance";
import { TeammateAccessHint } from "@/components/project/teammate-access-hint";
import { ContextWindowStatsButton } from "@/components/prompt/ContextWindowStatsButton";
import {
  MobileComposerAddButton,
  MobileComposerAddDrawer,
} from "@/components/prompt/composer-mobile/MobileComposerAdd";
import {
  MOBILE_COMPOSER_SURFACE_ATTR,
  mobileComposerSurfaceClass,
} from "@/components/prompt/composer-mobile/mobile-composer-surface";
import { useCloseOnShellSwitch } from "@/components/prompt/composer-mobile/use-close-on-shell-switch";
import { useMobileComposerCollapse } from "@/components/prompt/composer-mobile/use-mobile-composer-collapse";
import {
  createImageAttachmentDraft,
  focusPromptAttachmentPreviewTrigger,
  PromptAttachmentAtom,
  type PromptAttachmentDraft,
} from "@/components/prompt/ImageAttachmentControl";
import { ImportChipsRow } from "@/components/prompt/ImportChipsRow";
import { ImportMenu } from "@/components/prompt/ImportMenu";
import { useImportPicker } from "@/components/prompt/use-import-picker";
import { VoicePromptControl } from "@/components/prompt/VoicePromptControl";
import { AgentModelSelector } from "@/components/task-settings/AgentModelSelector";
import { Button, useIsMobile } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { useConnectBeforeSend, useGatedSubmit } from "@/hooks/use-connect-before-send";
import { useEditableProjects } from "@/hooks/use-editable-projects";
import { usePendingImportPoll } from "@/hooks/use-pending-import-poll";
import { useTabOwnedNavigate } from "@/hooks/use-tab-owned-navigate";
import { getAgentProviderForModel, getModel } from "@/lib/agent-models";
import { useTrialDailyUsed } from "@/lib/billing/trial-chat-states";
import { type ComposerMention, deserializeComposerMentions, serializeComposerMentions } from "@/lib/chat-mentions";
import {
  buildContextWindowStats,
  contextWindowMaxTokensForModel,
  shouldShowContextWindowStats,
} from "@/lib/context-window-stats";
import { readExploreTalentIntent } from "@/lib/explore-talent-intent";
import { TALENT_MODE_AVAILABLE } from "@/lib/hosted-surfaces";
import { decidePostCommitImportGuard, decidePreSendImportGuard } from "@/lib/imports-send-guard";
import { readLastProject, rememberLastProject } from "@/lib/last-project";
import { resolveProjectPromptDefaultId } from "@/lib/project-prompt-selection";
import { orderProjectsByFavorites } from "@/lib/project-rail-preferences";
import { talentTaskTypeLabel } from "@/lib/talent-task-type-presentation";
import { extractTrendItemIdFromPrompt } from "@/lib/trend-copy-prompt";
import { isSessionRejected, useAuthStore } from "@/stores/auth-store";
import { useBillingStore } from "@/stores/billing-store";
import { useChipsForKey, useImportsStore } from "@/stores/imports-store";
import { useProjectFavoritesStore } from "@/stores/project-favorites-store";
import { useProjectStore } from "@/stores/project-store";
import { useActiveTaskStore, useTaskStore } from "@/stores/task-store";
import { useUserPreferencesStore } from "@/stores/user-preferences-store";
import { useAppUpdateBlocker } from "../../hooks/use-app-update-safety";
// Relative import: the `@/` alias flakes for newly-added modules under `bun test`
// (AGENTS.md §4 #7), silently dropping this file's tests.
import { useTeamModelAllowlist } from "../../hooks/use-team-model-allowlist";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../../lib/agent-model-toggles";
import { insertPromptTranscript } from "../../lib/prompt-transcript";
import { adjustInsertionIndexForTextEdit } from "../../lib/skill-slash";
import { trialTaskModel, useTrialModelPolicy } from "../../lib/trial-model-policy";
import { secureUuid } from "../../utils/uuid";
import { PlannerStartProgress } from "../brief-planner/PlannerStartProgress";
import { ImageAnnotationDialog } from "../chat/ImageAnnotationDialog";
import { ConnectModelSheet } from "../connect-model/ConnectModelSheet";
import { useComposerKeyPaste } from "../connect-model/KeyPasteDialog";
import { ComposerChipRow } from "../prompt/ComposerChipRow";
import { ComposerMentionMenu } from "../prompt/ComposerMentionMenu";
import { attachmentBlockedText, ComposerStatusLine } from "../prompt/ComposerStatusLine";
import {
  PromptAttachmentPreviewDialog,
  type PromptAttachmentPreviewTarget,
} from "../prompt/PromptAttachmentPreviewDialog";
import { PromptAttachmentStatusAnnouncer } from "../prompt/PromptAttachmentStatusAnnouncer";
import {
  DESKTOP_COMPOSER_HEIGHT_CLASS,
  MOBILE_COMPOSER_EDITOR_MAX_HEIGHT_CLASS,
  PromptComposerEditor,
  type PromptComposerEditorHandle,
} from "../prompt/PromptComposerEditor";
import { reportAttachmentsWithoutProject } from "../prompt/prompt-attachment-upload-report";
// Relative import: the `@/` alias flakes for newly-added modules under `bun test`
// (AGENTS.md § Conditional gotchas), silently dropping this file's tests.
import { ATTACHMENT_LIMIT_MESSAGE, MAX_PROMPT_ATTACHMENTS } from "../prompt/prompt-attachments";
import {
  createPromptDocument,
  insertPromptDocumentAtoms,
  type PromptDocument,
  type PromptDocumentSelection,
  remapPromptDocumentText,
  replacePromptDocumentRange,
  trimPromptDocument,
} from "../prompt/prompt-document";
import { useComposerMentions } from "../prompt/use-composer-mentions";
import { useComposerPaste } from "../prompt/use-composer-paste";
import { useDraftOwner } from "../prompt/use-draft-owner";
import {
  buildExploreSubmissionPayload,
  useExploreAttachments,
  useNewTaskComposerEvents,
} from "../prompt/use-explore-attachments";
import { usePromptAttachmentUploads } from "../prompt/use-prompt-attachment-uploads";
import {
  useComposerAttachmentKey,
  usePromptAttachments,
  useReleaseComposerAttachments,
} from "../prompt/use-prompt-attachments";
// Relative import: the `@/` alias flakes for newly-added modules under `bun test`
// (AGENTS.md § Conditional gotchas), silently dropping this file's tests.
import { VoiceEqualizer } from "../prompt/VoiceEqualizer";
import { buildNewTaskInitialMessageInput } from "./assignee-picker/new-task-message-input";
import { ComposerProjectPicker, NEW_PROJECT_SENTINEL } from "./composer-project-picker";
import { ComposerResponsibilityMenu } from "./composer-responsibility-menu";
import { ComposerResponsibilitySlot } from "./composer-responsibility-slot";
import { HumanTaskTypeSelect } from "./human-task-type-select";
import { newChatStartErrorMessage, persistPromptDraft, readStoredPromptDraft } from "./new-chat-draft-helpers";
import { takeHandedOffNewChatFiles } from "./new-chat-file-handoff";
import { firstSendNavigationState, postsProjectMessage, settleFirstSend } from "./new-chat-first-send-outcome";
import { sendNewChatFirstTurn } from "./new-chat-initial-submit";
import { ComposerSettingsCard } from "./new-chat-mobile/composer-settings-card";
import { MobileNewChatComposer } from "./new-chat-mobile/MobileNewChatComposer";
import { MobileInlineNewChatComposer } from "./new-chat-mobile/mobile-inline-new-chat-composer";
import { hasConfirmedNoEditableProjects, resolveComposerPlaceholder } from "./new-chat-placeholder";
import { NEW_TASK_SUBMIT_ARIA_LABEL, NEW_TASK_SUBMIT_LABEL } from "./new-chat-submit-copy";
import { type PackTask, packForSend } from "./pack-task";
import { buildTalentBriefAttemptFingerprint } from "./talent-brief-attempt-fingerprint";
import { sendTalentBrief } from "./talent-brief-submission";
import { type PlannerSendNext, plannerSendDestination } from "./talent-planner/lead-trial";
import { TalentPlannerPage } from "./talent-planner/talent-planner-page";
import { useTalentPlannerRoute } from "./talent-planner/talent-planner-route";
import { useTalentPlannerMode } from "./talent-planner/use-talent-planner";
import { sendTeammateTask, type TeammateUploadCache } from "./teammate-task-submission";
import { useFreeMemberNoProject } from "./use-free-member-no-project";
import { useHumanTaskType } from "./use-human-task-type";
import { useSignedOutComposer } from "./use-signed-out-composer";
import { type UnresolvedHumanCreate, useUnresolvedHumanCreate } from "./use-unresolved-human-create";

export { buildNewTaskInitialMessageInput } from "./assignee-picker/new-task-message-input";

import { useComposerTalentMode } from "./use-composer-talent-mode";

/** Feature 08: composer-wide draft key for chips attached pre-task. */
const RECENTS_DRAFT_KEY = "draft:recents";

const PROMPT_EXAMPLES = [
  "Landing page for an AI design studio launch",
  "Pitch deck for a seed-stage AI productivity startup",
  "Dashboard for a growth team tracking revenue and retention",
  "Website for a boutique software agency",
  "Product page for an AI research assistant",
] as const;

interface NewChatSubmissionAttempt {
  fingerprint: string;
  idempotencyKey: string;
  taskId: string | null;
  workspaceSourcePath: string | null;
  importsCommitted: boolean;
  importReplacementRequired: boolean;
  attachments: PromptAttachment[] | null;
  agentMessageAccepted: boolean;
  /** The planner is on: the task opens on its planning step and waits for "Build my version". */
  briefPlanned: boolean;
  sessionId: string | null;
  /** The first message was saved On hold (the turn gate refused it): no turn runs until Start task. */
  held: boolean;
  projectMessageAttempted: boolean;
}

export function NewChatTypeCards({
  className,
  checkBilling = true,
  mobileFloating = false,
  mobileInline = false,
  onResponsibilityChange,
  onTalentAvailabilityChange,
  pinnedTaskTypeId = null,
  packTask = null,
}: {
  className?: string;
  checkBilling?: boolean;
  mobileFloating?: boolean;
  /** On a phone, keeps the composer in the page flow with the desktop's one-row toolbar of dropdowns. */
  mobileInline?: boolean;
  /** Mirrors the Agent/Human mode to the page; the composer stays its owner. */
  onResponsibilityChange?: (value: TaskResponsibility) => void;
  onTalentAvailabilityChange?: (value: boolean) => void;
  /** The task type a Talent brief is pinned to (a /new badge); null lets the briefing agent choose. */
  pinnedTaskTypeId?: string | null;
  /** A pack the person already paid for (Black Friday): Human sends its task, with its own type and no plan lock. */
  packTask?: PackTask | null;
}) {
  const beginTabOwnedNavigation = useTabOwnedNavigate();
  const isMobile = useIsMobile();
  const mobileComposer = mobileFloating && isMobile;
  const inlinePhoneComposer = mobileInline && isMobile && !mobileComposer;
  const [projectSheetOpen, setProjectSheetOpen] = useState(false);
  const [addSheetOpen, setAddSheetOpen] = useState(false);
  const [settingsCardOpen, setSettingsCardOpen] = useState(false);
  // The picker sheets belong to one shell; a fold or unfold must not leave one
  // latched open to pop back on the next switch.
  useCloseOnShellSwitch(isMobile, () => {
    setProjectSheetOpen(false);
    setAddSheetOpen(false);
    setSettingsCardOpen(false);
  });
  const editorRef = useRef<PromptComposerEditorHandle | null>(null);
  const focusEditor = useCallback(() => editorRef.current?.focus(), []);
  const {
    collapsed,
    focused: composerFocused,
    setCollapsed,
    onFocus: handleComposerFocus,
    onBlur: handleComposerBlur,
    onPointerDown: handleComposerPointerDown,
  } = useMobileComposerCollapse({
    enabled: mobileComposer,
    drawerOpen: addSheetOpen || settingsCardOpen,
    focusEditor,
  });
  const composerCollapsed = mobileComposer && collapsed;
  const [searchParams, setSearchParams] = useSearchParams();
  // The work item a Human brief starts from (`talent-brief-path.ts`): part of its create's identity.
  const humanWorkItemId = searchParams.get("workItemId");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastActiveProjectRef = useRef<string | null>(null);
  const projectsLoading = useProjectStore((s) => s.isLoading);
  const projectsFetched = useProjectStore((s) => s.hasFetched);
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  const createProject = useProjectStore((s) => s.createProject);
  const createTask = useTaskStore((s) => s.createTask);
  const setActiveTaskId = useActiveTaskStore((s) => s.setActiveTaskId);
  // The stored draft belongs to the account it was written for; the admin who
  // returns from an impersonation does not get the client's.
  const currentUserId = useAuthStore((s) => s.user?.id ?? null);
  // The stored draft is wire text: its mention tokens come back as `@Name` plus picked mentions.
  const [initialDraft] = useState(() =>
    deserializeComposerMentions(searchParams.get("prompt")?.trim() ?? readStoredPromptDraft(currentUserId)),
  );
  const [promptDocument, setPromptDocumentState] = useState(() => createPromptDocument(initialDraft.text));
  const promptDocumentRef = useRef(promptDocument);
  const [mentions, setMentionsState] = useState(initialDraft.mentions);
  const mentionsRef = useRef(mentions);
  const persistDraft = useCallback(
    (text: string) => {
      persistPromptDraft(serializeComposerMentions(text, mentionsRef.current).text, currentUserId);
    },
    [currentUserId],
  );
  const setMentions = useCallback(
    (update: SetStateAction<ComposerMention[]>) => {
      const next = typeof update === "function" ? update(mentionsRef.current) : update;
      if (next === mentionsRef.current) return;
      mentionsRef.current = next;
      setMentionsState(next);
      persistDraft(promptDocumentRef.current.text);
    },
    [persistDraft],
  );
  const pendingAttachmentSelectionRef = useRef<PromptDocumentSelection | null>(null);
  const setPromptDocument: (update: SetStateAction<PromptDocument>) => void = useCallback(
    (update: SetStateAction<PromptDocument>) => {
      const current = promptDocumentRef.current;
      const next = typeof update === "function" ? update(current) : update;
      pendingAttachmentSelectionRef.current = null;
      promptDocumentRef.current = next;
      setPromptDocumentState(next);
    },
    [],
  );
  const prompt = promptDocument.text;
  const signedOutComposer = useSignedOutComposer(prompt);
  const { signedOut } = signedOutComposer;
  const setPrompt = useCallback(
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
  const composerMentions = useComposerMentions({
    value: prompt,
    setValue: setPrompt,
    editorRef,
    mentions,
    setMentions,
  });
  const [previewTarget, setPreviewTarget] = useState<PromptAttachmentPreviewTarget | null>(null);
  const [annotatingId, setAnnotatingId] = useState<string | null>(null);
  const submissionAttemptRef = useRef<NewChatSubmissionAttempt | null>(null);
  // A teammate send that failed after uploading keeps those project files here, so a retry reuses them.
  const teammateUploadCacheRef = useRef<TeammateUploadCache>(new WeakMap());
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceAnalyser, setVoiceAnalyser] = useState<AnalyserNode | null>(null);
  // Tapping the mic in the collapsed pill expands the composer and hands the
  // recording take to the always-mounted expanded VoicePromptControl instance.
  const [pendingVoiceStart, setPendingVoiceStart] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const handlePromptAttachmentLimit = useCallback(() => {
    toast.info(ATTACHMENT_LIMIT_MESSAGE);
  }, []);
  // A new chat's attachments are this composer's own: kept (uploads included)
  // while its tab is hidden, released once it is really gone.
  const attachmentKey = useComposerAttachmentKey(null);
  useReleaseComposerAttachments(attachmentKey, fileInputRef);
  const { promptAttachments, promptAttachmentById, appendPromptAttachments, setPromptAttachments } =
    usePromptAttachments(MAX_PROMPT_ATTACHMENTS, handlePromptAttachmentLimit, attachmentKey);
  // The account behind this tab can change while the composer stays mounted:
  // another tab can start an impersonation and this tab adopts it without a
  // navigation. What is on screen then belongs to the account that left, so it
  // is dropped and the new account's own draft is read — the handoff put it
  // back in the ordinary key. The reset runs before the browser can hand this
  // tab a keystroke, so no edit can write the old account's words under the new
  // account.
  const readOwnerDraft = useCallback(
    () => deserializeComposerMentions(readStoredPromptDraft(currentUserId)),
    [currentUserId],
  );
  const applyOwnerDraft = useCallback(
    (draft: { text: string; mentions: ComposerMention[] }) => {
      mentionsRef.current = draft.mentions;
      setMentionsState(draft.mentions);
      setPromptDocument(createPromptDocument(draft.text));
      // The files staged for the old account's message are not the new account's
      // to send.
      setPromptAttachments([]);
    },
    [setPromptDocument, setPromptAttachments],
  );
  useDraftOwner(currentUserId, readOwnerDraft, applyOwnerDraft);
  const {
    uploadStates: promptAttachmentUploadStates,
    uploadedAttachments,
    uploading: promptAttachmentsUploading,
    uploadError: promptAttachmentUploadError,
    retryUpload: retryPromptAttachmentUpload,
    discardUpload: discardPromptAttachmentUpload,
    hasDeferredUploads,
    prepareDeferredUploads,
  } = usePromptAttachmentUploads(selectedProjectId, promptAttachments, attachmentKey);
  const insertAttachmentDrafts = useCallback(
    (incoming: PromptAttachmentDraft[], selection?: PromptDocumentSelection): void => {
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
    [appendPromptAttachments, setPromptDocument],
  );
  const composerPaste = useComposerPaste({ attachments: promptAttachments, insert: insertAttachmentDrafts });
  const {
    attachments: exploreAttachments,
    remove: removeExploreAttachment,
    clear: clearExploreAttachments,
    blockingReason: exploreBlockingReason,
  } = useExploreAttachments();
  const exploreSubmission = useMemo(
    () => buildExploreSubmissionPayload({ text: promptDocument.text, attachments: exploreAttachments }),
    [exploreAttachments, promptDocument.text],
  );
  const resolvedTrendItemId = extractTrendItemIdFromPrompt(exploreSubmission.text);
  const [exampleIndex, setExampleIndex] = useState(0);
  const [creatingProject, setCreatingProject] = useState(false);
  const [creatingBusy, setCreatingBusy] = useState(false);
  const favoriteProjectIds = useProjectFavoritesStore((state) => state.favoriteProjectIds);
  const defaultModel = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const favoriteModel = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const reasoningEffort = useUserPreferencesStore((s) => s.agentReasoningEffort);
  const defaultImageModel = useUserPreferencesStore((s) => s.defaultImageModel);
  const defaultVideoModel = useUserPreferencesStore((s) => s.defaultVideoModel);
  const setDefaultImageModel = useUserPreferencesStore((s) => s.setDefaultImageModel);
  const setDefaultVideoModel = useUserPreferencesStore((s) => s.setDefaultVideoModel);
  const persistModel = useUserPreferencesStore((s) => s.setAgentModel);
  const persistFavoriteModel = useUserPreferencesStore((s) => s.setFavoriteAgentModel);
  const persistTaskAgentModel = useUserPreferencesStore((s) => s.setTaskAgentModel);
  const persistReasoningEffort = useUserPreferencesStore((s) => s.setAgentReasoningEffort);
  const modelToggles = useUserPreferencesStore((s) => s.modelToggles);
  const [selectedModel, setSelectedModel] = useState<AgentModelId>(defaultModel);
  const homeImport = useHomeImport(fetchProjects);
  const teamModelAllowlist = useTeamModelAllowlist();
  const trialPolicy = useTrialModelPolicy();
  // What this new chat runs on. The saved pick stays the person's own: a trial
  // that cannot run it falls back to a trial model for this turn, and the saved
  // favorite comes back when the trial ends. The server refuses a locked model
  // or a locked tier, so the composer sends what the trial allows.
  const effectiveModel = trialTaskModel(trialPolicy, selectedModel).model;
  const selectedProvider = getAgentProviderForModel(effectiveModel);
  const mobileModelGroups = useMemo(
    () =>
      agentModelPickerGroups(
        modelToggles ?? DEFAULT_AGENT_MODEL_TOGGLES,
        effectiveModel,
        teamModelAllowlist,
        trialPolicy?.models ?? null,
      ),
    [modelToggles, effectiveModel, teamModelAllowlist, trialPolicy],
  );
  const fixedReasoningEffort = getModel(effectiveModel).fixedReasoningEffort;
  const [designMdContent, setDesignMdContent] = useState<string | null>(null);
  const projectSelectionLocked = promptAttachments.length > 0;
  // Feature 08: staged chips live in the imports store under RECENTS_DRAFT_KEY
  // and get committed at task creation. The "+" menu / paste open the OS
  // picker directly via this hook — no intermediate modal.
  const importPicker = useImportPicker(RECENTS_DRAFT_KEY);
  const stagedImportChips = useChipsForKey(RECENTS_DRAFT_KEY);
  const commitStagedImports = useImportsStore((s) => s.commitStagedImports);
  const getBlockingChipState = useImportsStore((s) => s.getBlockingChipState);
  // Fix-D commit 21 — §16 pattern parity with PromptBar. Most of the time
  // `activeTaskId` is null on this surface (the user is staging imports
  // before a task exists), so the hook is a no-op. It only fires after
  // task creation if a file_folder upload races to the next render —
  // matches the PromptBar contract so a future composer doesn't have to
  // re-discover the wiring.
  const activeTaskId = useActiveTaskStore((s) => s.activeTaskId);
  usePendingImportPoll(activeTaskId);
  // Typed-but-unsent prose is the most expensive thing on this screen: a long
  // prompt can represent an hour of work that lives nowhere but this textarea.
  // AgentPromptBar already counts its own text; without the same terms here the
  // safe-scope pages (/recents, new task) auto-reload a full composer away.
  useAppUpdateBlocker(
    prompt.trim().length > 0 ||
      promptDocument.atoms.length > 0 ||
      promptAttachments.length > 0 ||
      stagedImportChips.length > 0 ||
      submitting ||
      voiceBusy ||
      promptAttachmentsUploading ||
      creatingProject ||
      creatingBusy ||
      previewTarget !== null ||
      annotatingId !== null,
  );

  useEffect(() => {
    void fetchProjects();
  }, [fetchProjects]);

  useEffect(() => {
    const incoming = searchParams.get("prompt")?.trim();
    if (!incoming) return;
    const incomingDraft = deserializeComposerMentions(incoming);
    setMentions(incomingDraft.mentions);
    setPrompt(incomingDraft.text);
    persistDraft(incomingDraft.text);
    setSearchParams(
      (params) => {
        params.delete("prompt");
        return params;
      },
      { replace: true },
    );
    setTimeout(() => editorRef.current?.focus(), 50);
  }, [searchParams.get, setPrompt, setSearchParams, setMentions, persistDraft]); // eslint-disable-line react-hooks/exhaustive-deps -- consume prompt URL once

  const editableProjects = useEditableProjects(activeProjectId);
  const favoriteProjectIdSet = useMemo(() => new Set(favoriteProjectIds), [favoriteProjectIds]);
  const promptProjects = useMemo(
    () => orderProjectsByFavorites(editableProjects, favoriteProjectIdSet),
    [editableProjects, favoriteProjectIdSet],
  );
  // Distinguish "still hydrating" from "genuinely no editable project". The
  // backend seeds a Default Project at verification, so an empty list almost
  // always means the fetch hasn't resolved yet — surfacing "No editable
  // projects" + a disabled prompt in that window reads as a dead end (P2-10).
  // With none confirmed, the project picker stays open: its "Add new project" entry is the way in
  // (a member whose team group sees only their own work starts with no project they can edit).
  const noEditableProjects = hasConfirmedNoEditableProjects({
    editableProjectCount: editableProjects.length,
    projectsLoading,
    projectsFetched,
  });

  useEffect(() => {
    if (projectSelectionLocked) return;
    if (editableProjects.length === 0) {
      setSelectedProjectId(null);
      return;
    }

    const editableIds = new Set(editableProjects.map((project) => project.id));
    if (activeProjectId && activeProjectId !== lastActiveProjectRef.current && editableIds.has(activeProjectId)) {
      lastActiveProjectRef.current = activeProjectId;
      setSelectedProjectId(activeProjectId);
      return;
    }

    const smartDefault = resolveProjectPromptDefaultId({
      projects: editableProjects,
      favoriteProjectIds,
      lastProjectId: readLastProject(),
      currentProjectId: activeProjectId,
    });

    setSelectedProjectId((current) => (current && editableIds.has(current) ? current : smartDefault));
  }, [activeProjectId, editableProjects, favoriteProjectIds, projectSelectionLocked]);

  const shouldRotatePlaceholder =
    !mobileComposer && !voiceBusy && promptDocument.text.length === 0 && promptDocument.atoms.length === 0;
  useEffect(() => {
    if (!shouldRotatePlaceholder) return;
    let timer: number | null = null;
    const syncTimer = () => {
      if (timer !== null) window.clearInterval(timer);
      timer = document.hidden
        ? null
        : window.setInterval(() => setExampleIndex((index) => (index + 1) % PROMPT_EXAMPLES.length), 2600);
    };
    syncTimer();
    document.addEventListener("visibilitychange", syncTimer);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", syncTimer);
    };
  }, [shouldRotatePlaceholder]);

  useEffect(() => {
    const id = searchParams.get("projectId");
    if (id && editableProjects.some((p) => p.id === id)) setSelectedProjectId(id);
  }, [editableProjects, searchParams, setSelectedProjectId]);
  const selectedProject = editableProjects.find((project) => project.id === selectedProjectId) ?? null;
  // Read at mount only: the talent mode takes these as its starting picks.
  const exploreIntent = readExploreTalentIntent(searchParams);
  const talentMode = useComposerTalentMode(
    {
      editableProjects,
      selectedProject,
      projectSelectionLocked,
      setSelectedProjectId,
      talentSettingUp: homeImport.settingUpTalent,
      initialResponsibility: exploreIntent.human ? "human" : "agent",
      initialPreferredTalentId: exploreIntent.talentId,
      initialTeammateId: searchParams.get("teammateId"),
      initialExpertChosen: exploreIntent.taskTypeSlug !== null,
      skipTeammatePreselect: packTask !== null,
    },
    onResponsibilityChange,
  );
  const {
    responsibility,
    talentSendReady,
    talentSendBlocked,
    expertNeedsPlan,
    linkedProject: talentLinkedProject,
  } = talentMode;
  // A Black Friday pack is a Human task already paid for: New task opens on Human once the pack is known
  // (it is read after mount), so the brief does not go to the agent by mistake. The person can still switch.
  // Only when the pack is the account's ONLY plan: no agent plan (billing reports "none") and no talent plan.
  // A client who also pays for agents or a talent plan keeps today's default.
  const billingPlan = useBillingStore((s) => s.status?.plan ?? null);
  const packIsOnlyPlan = packTask !== null && billingPlan === "none" && talentMode.talentPlanMissing;
  const { changeResponsibility, talentAvailable } = talentMode;
  const packOpenedHumanRef = useRef(false);
  useEffect(() => {
    // Once, as soon as Human can be picked: a later switch to Agent is the person's choice.
    if (!packIsOnlyPlan || !talentAvailable || packOpenedHumanRef.current) return;
    packOpenedHumanRef.current = true;
    changeResponsibility("human");
  }, [packIsOnlyPlan, talentAvailable, changeResponsibility]);
  // Human mode's task type (#4990): pre-filled from the prompt, editable; a teammate's task has none.
  const humanTaskType = useHumanTaskType({
    enabled: responsibility === "human" && !talentMode.teammate && !signedOut,
    prompt,
    pinnedTaskTypeId,
    // Planner mode (#5162) asks for the type at Send; a saved task's brief keeps today's field.
    askOnce: !humanWorkItemId,
  });
  // Planner mode (#5162): with the matching-first switch on, Send asks the type and the description first.
  // Until the composer knows the switch (its first type answer), Send still starts the planner, whose own
  // inference says whether the switch is on; off, the request goes on as today's flow.
  const plannerSwitchOffRef = useRef<() => void>(() => undefined);
  const onPlannerSwitchOff = useCallback(() => plannerSwitchOffRef.current(), []);
  const talentPlanner = useTalentPlannerMode({
    // A pack with no known type keeps the direct send: the planner has nothing to pin.
    enabled:
      responsibility === "human" &&
      !talentMode.teammate &&
      !humanWorkItemId &&
      (!packTask || packTask.taskTypeSlug !== null) &&
      humanTaskType.enabled !== false,
    pinnedTaskTypeId,
    packTypeSlug: packTask?.taskTypeSlug ?? null,
    onSwitchOff: onPlannerSwitchOff,
  });
  // A Human create whose outcome is unknown keeps its key and type; the type field is locked meanwhile.
  const unresolvedHumanCreate = useUnresolvedHumanCreate();
  const showResponsibilitySwitch =
    TALENT_MODE_AVAILABLE && !resolvedTrendItemId && (talentMode.talentAvailable || responsibility === "human");
  useEffect(() => {
    onTalentAvailabilityChange?.(talentMode.talentAvailable);
  }, [onTalentAvailabilityChange, talentMode.talentAvailable]);
  const { freeMember, ...freeNoProject } = useFreeMemberNoProject(checkBilling, noEditableProjects);
  // Today's free-trial allowance is used up: a new Agent task would only be held with nobody
  // to release it at the refill, so Send waits for the refill (the composer opens by itself).
  const trialUsedUp = useTrialDailyUsed(
    useBillingStore((s) => s.status),
    useBillingStore((s) => s.fetchStatus),
  );
  const trialPaused = checkBilling && responsibility === "agent" ? trialUsedUp : null;
  // A paid pack sends through its own task route: no seat, plan or linked-project rule applies to it.
  const packSend = packForSend(responsibility, Boolean(talentMode.teammate), packTask);
  const canSubmitSignedIn =
    trialPaused === null &&
    (prompt.trim().length > 0 || promptDocument.atoms.length > 0 || exploreAttachments.length > 0) &&
    !!selectedProject &&
    !submitting &&
    !voiceBusy &&
    !promptAttachmentsUploading &&
    !promptAttachmentUploadError &&
    !exploreBlockingReason &&
    (uploadedAttachments !== null || hasDeferredUploads) &&
    (packSend !== null
      ? // The pack's task carries text only: files stay with the composer until it can send them.
        promptAttachments.length === 0 && exploreAttachments.length === 0
      : talentSendReady(selectedProject));
  // Signed out there is no project, upload or balance to wait for: any text is ready to start from.
  const canSubmit = signedOut ? signedOutComposer.canStart : canSubmitSignedIn;

  useEffect(() => {
    if (!selectedProjectId) {
      setDesignMdContent(null);
      return;
    }
    let cancelled = false;
    void getProjectDesignMd(selectedProjectId)
      .then((resolution) => {
        if (cancelled) return;
        const content = resolution.effective.trim();
        setDesignMdContent(content.length > 0 ? content : null);
      })
      .catch(() => {
        if (!cancelled) setDesignMdContent(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  const contextStats = useMemo(
    () =>
      buildContextWindowStats([], selectedProvider, {
        designMdContent,
        maxTokens: contextWindowMaxTokensForModel(effectiveModel, selectedProvider),
      }),
    [designMdContent, effectiveModel, selectedProvider],
  );

  const handleVoiceTranscript = useCallback(
    (transcript: string, selection: PromptDocumentSelection): void => {
      const next = insertPromptTranscript(promptDocument.text, transcript, selection.start, selection.end);
      const beforeLength = selection.start;
      const afterLength = promptDocument.text.length - selection.end;
      const replacement = next.value.slice(beforeLength, next.value.length - afterLength);
      const edit = replacePromptDocumentRange(promptDocument, selection, replacement);
      setPromptDocument(edit.document);
      persistDraft(edit.document.text);
      submissionAttemptRef.current = null;
      window.requestAnimationFrame(() => editorRef.current?.focus({ start: next.cursor, end: next.cursor }));
    },
    [promptDocument, setPromptDocument, persistDraft],
  );

  const handleProjectChange = useCallback(
    (projectId: string) => {
      if (projectSelectionLocked) return;
      if (projectId === NEW_PROJECT_SENTINEL) {
        if (!freeMember) setCreatingProject(true);
        return;
      }
      setSelectedProjectId(projectId);
      setActiveProjectId(projectId);
      rememberLastProject(projectId);
    },
    [freeMember, projectSelectionLocked, setActiveProjectId],
  );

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

  const addPromptAttachments = useCallback(
    (incoming: File[], selection?: PromptDocumentSelection) => {
      setDragActive(false);
      if (incoming.length === 0) return;
      if (!selectedProject) {
        reportAttachmentsWithoutProject(incoming, null);
        toast.info("Choose a project before adding files.");
        return;
      }
      insertAttachmentDrafts(
        incoming.map((file) => createImageAttachmentDraft(file)),
        selection,
      );
      window.requestAnimationFrame(() => editorRef.current?.focus());
    },
    [insertAttachmentDrafts, selectedProject],
  );

  // Files another composer handed off here (?handoff=) arrive once a project is selected.
  const handoffId = searchParams.get("handoff");
  useEffect(() => {
    if (!handoffId || !selectedProject) return;
    const handedOff = takeHandedOffNewChatFiles(handoffId);
    if (handedOff.length > 0) addPromptAttachments(handedOff);
    setSearchParams(
      (params) => {
        params.delete("handoff");
        return params;
      },
      { replace: true },
    );
  }, [handoffId, selectedProject, addPromptAttachments, setSearchParams]);

  const handleFilesSelected = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const chosen = Array.from(event.target.files ?? []);
      event.target.value = "";
      addPromptAttachments(chosen);
    },
    [addPromptAttachments],
  );

  const handleDragOver = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDragActive(true);
  }, []);
  const handleDragLeave = useCallback((event: React.DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragActive(false);
  }, []);

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (!Array.from(event.dataTransfer.types).includes("Files")) return;
      event.preventDefault();
      event.stopPropagation();
      addPromptAttachments(Array.from(event.dataTransfer.files ?? []));
    },
    [addPromptAttachments],
  );

  // Self-host first run: no model yet → the Connect model sheet before the first Send.
  const connectGate = useConnectBeforeSend({
    enabled: responsibility !== "human",
    selectedModel: effectiveModel,
    modelGroups: mobileModelGroups,
    switchModel: (model) => {
      setSelectedModel(model as AgentModelId);
      persistModel(model as AgentModelId);
    },
    prompt,
    projectId: selectedProjectId,
  });
  const keyPaste = useComposerKeyPaste({
    fallback: composerPaste.onPasteText,
    insertText: (text, selection) => {
      const next = replacePromptDocumentRange(promptDocument, selection, text).document;
      setPromptDocument(next);
      persistDraft(next.text);
    },
  });

  const submitWithProject = useCallback(
    async (
      project: Project,
      planner?: {
        taskTypeId: string;
        description: string;
        /** A client with no plan (#4973): the trial checkout or the plans page, back to the saved task. */
        destination?: (taskId: string) => string | null;
      },
    ) => {
      // Captured before the first await: the chat belongs to the tab the user
      // submitted from, even if they switch tabs while the request is in flight.
      const navigate = beginTabOwnedNavigation();
      const submittedDocument = trimPromptDocument(promptDocument);
      const submission = buildExploreSubmissionPayload({
        text: submittedDocument.text,
        attachments: exploreAttachments,
      });
      const submittedBody = submission.text.trim();
      // Settled before the attempt's fingerprint: the worker refuses a create key reused for another type.
      // Send is disabled while it settles (a few seconds at most, `useHumanTaskType`), so it never sends twice.
      // An earlier create with an unknown outcome keeps its type (and key): another would be a second brief.
      let talentTaskTypeId = pinnedTaskTypeId;
      // "Assign to" names the talent, in Planner mode too (#5175): the Planner has no talent step.
      const preferredTalentId = talentMode.preferredTalentId;
      if (responsibility === "human" && !talentMode.teammate) {
        setSubmitting(true);
        const pendingCreate = unresolvedHumanCreate.match({
          projectId: project.id,
          preferredTalentId,
          workItemId: humanWorkItemId,
        });
        // A brief already created (its first message failed) keeps its type: the Planner cannot change it.
        if (planner && pendingCreate && pendingCreate.taskTypeId !== planner.taskTypeId) {
          const kept = talentPlanner.catalog.find((type) => type.id === pendingCreate.taskTypeId);
          toast.error(
            `This task was already created as ${kept ? talentTaskTypeLabel(kept) : "another type"}. Pick that type to send it.`,
          );
          setSubmitting(false);
          return;
        }
        talentTaskTypeId = pendingCreate
          ? pendingCreate.taskTypeId
          : planner
            ? planner.taskTypeId
            : ((await humanTaskType.resolveForSend(submittedBody)) ?? pinnedTaskTypeId);
      }
      // The agent message and a teammate task body carry mention tokens (the server
      // notifies tagged teammates from them); the task brief and project message keep plain `@Name`.
      const mentionSerialization = composerMentions.serializeMentions(submittedBody);
      const mentionSnapshot = composerMentions.mentions;
      const fingerprint = buildTalentBriefAttemptFingerprint({
        responsibility,
        // The worker refuses a create key reused for another pinned type or talent, so either is a new attempt.
        pinnedTaskTypeId: talentTaskTypeId,
        preferredTalentId: responsibility === "human" ? preferredTalentId : null,
        teammateId: responsibility === "human" ? talentMode.teammateId : null,
        workItemId: responsibility === "human" ? humanWorkItemId : null,
        plannerDescription: planner?.description ?? null,
        projectId: project.id,
        submittedDocument: { ...submittedDocument, text: submittedBody },
        provider: selectedProvider,
        trendItemId: resolvedTrendItemId,
        model: effectiveModel,
        reasoningEffort,
        imageModel: defaultImageModel,
        promptAttachments,
        explore: exploreAttachments,
      });
      let attempt = submissionAttemptRef.current;
      if (!attempt || attempt.fingerprint !== fingerprint) {
        attempt = {
          fingerprint,
          idempotencyKey: secureUuid(),
          taskId: null,
          workspaceSourcePath: null,
          importsCommitted: false,
          importReplacementRequired: false,
          attachments: null,
          agentMessageAccepted: false,
          briefPlanned: false,
          sessionId: null,
          held: false,
          projectMessageAttempted: false,
        };
        submissionAttemptRef.current = attempt;
      }
      const draftSnapshot = promptDocument;
      const attachmentSnapshot = promptAttachments;
      const messageBody =
        submittedBody ||
        attachmentSnapshot.map((draft) => draft.file?.name ?? draft.existing?.name ?? "file").join(", ");
      let composerCleared = false;
      let humanCreate: UnresolvedHumanCreate | null = null;
      setSubmitting(true);
      try {
        if (responsibility === "human") {
          // An unlinked project cannot send a talent task; the composer is already showing why.
          if (packSend) {
            const taskId = await packSend.send({ projectId: project.id, brief: planner?.description ?? messageBody });
            setPromptDocument(createPromptDocument());
            persistDraft("");
            composerMentions.clearMentions();
            rememberLastProject(project.id);
            navigate(`/tasks/${encodeURIComponent(taskId)}`);
            return;
          }
          if (!talentSendReady(project)) return;
          if (talentMode.teammate) {
            // A teammate's task stays in Studio: no brief agent, no turn, nothing pending to show.
            const { taskId } = await sendTeammateTask({
              projectId: project.id,
              idempotencyKey: attempt.idempotencyKey,
              assignee: talentMode.teammate,
              addToProject: talentMode.addTeammateToProject,
              // The teammate-task route parses mention tokens and notifies tagged teammates.
              body: mentionSerialization.text,
              // Files ride on the task's first message; Explore chips are refused, never dropped.
              files: attachmentSnapshot,
              chipCount: exploreAttachments.length,
              uploadCache: teammateUploadCacheRef.current,
            });
            setPromptDocument(createPromptDocument());
            // The files now live in the project; any staged chat copy of them is no longer needed.
            for (const draft of attachmentSnapshot) void discardPromptAttachmentUpload(draft.id);
            setPromptAttachments([]);
            persistDraft("");
            composerMentions.clearMentions();
            rememberLastProject(project.id);
            navigate(`/tasks/${encodeURIComponent(taskId)}`);
            return;
          }
          const resolvedUploads = hasDeferredUploads ? await prepareDeferredUploads() : uploadedAttachments;
          if (!resolvedUploads || resolvedUploads.length !== attachmentSnapshot.length) {
            throw new Error(promptAttachmentUploadError ?? "Wait for attachments to finish uploading.");
          }
          const boundCreate = unresolvedHumanCreate.bind({
            projectId: project.id,
            preferredTalentId,
            workItemId: humanWorkItemId,
            idempotencyKey: attempt.idempotencyKey,
            taskTypeId: talentTaskTypeId,
          });
          humanCreate = boundCreate;
          const brief = await sendTalentBrief({
            projectId: boundCreate.projectId,
            ...(boundCreate.workItemId ? { workItemId: boundCreate.workItemId } : {}),
            idempotencyKey: boundCreate.idempotencyKey,
            preferredTalentId: boundCreate.preferredTalentId,
            taskTypeId: boundCreate.taskTypeId,
            ...(planner ? { plannerDescription: planner.description } : {}),
            body: messageBody,
            uploads: resolvedUploads,
            onCreated: () => unresolvedHumanCreate.markCreated(boundCreate),
          });
          unresolvedHumanCreate.settle(boundCreate);
          talentPlanner.cancel();
          setPromptDocument(createPromptDocument());
          persistDraft("");
          composerMentions.clearMentions();
          setPromptAttachments([]);
          clearExploreAttachments();
          rememberLastProject(project.id);
          // The Planner page is spent once the task exists: Back from the task skips it.
          const destination = planner?.destination?.(brief.taskId) ?? null;
          navigate(destination ?? `/tasks/${encodeURIComponent(brief.taskId)}`, {
            ...(destination ? {} : { state: firstSendNavigationState(brief.sessionId, brief.held) }),
            ...(planner ? { replace: true } : {}),
          });
          return;
        }
        if (!attempt.taskId) {
          const task = resolvedTrendItemId
            ? (
                await cloneGalleryItem(resolvedTrendItemId, {
                  projectId: project.id,
                  idempotencyKey: attempt.idempotencyKey,
                })
              ).task
            : await createTask(
                {
                  brief: messageBody,
                  projectId: project.id,
                },
                { idempotencyKey: attempt.idempotencyKey },
              );
          attempt.taskId = task.id;
          attempt.workspaceSourcePath = "workspaceSourcePath" in task ? (task.workspaceSourcePath ?? null) : null;
          // The person's own pick, not the trial's fallback: the task keeps the
          // model they chose, and the trial maps it per turn, exactly like an
          // existing task's chat. The saved pick comes back when the trial ends.
          persistTaskAgentModel(task.id, selectedModel);
        }
        const taskId = attempt.taskId;
        const workspaceSourceNote =
          attempt.workspaceSourcePath && attempt.workspaceSourcePath !== "."
            ? `\n\nCopied Trend files: ${attempt.workspaceSourcePath}/`
            : "";
        const effectiveAgentBody = `${mentionSerialization.text}${workspaceSourceNote}`;
        const effectiveProjectBody = `${messageBody}${workspaceSourceNote}`;
        rememberLastProject(project.id);

        if (!attempt.importsCommitted) {
          if (attempt.importReplacementRequired && getBlockingChipState(RECENTS_DRAFT_KEY).total === 0) {
            toast.error("Re-attach the failed imports before retrying this chat.");
            return;
          }
          const commitResult = await commitStagedImports(RECENTS_DRAFT_KEY, taskId);
          const postDecision = decidePostCommitImportGuard(commitResult);
          if (postDecision.action !== "send") {
            if (postDecision.toast.tone === "success") toast.success(postDecision.toast.message);
            else if (postDecision.toast.tone === "error") toast.error(postDecision.toast.message);
            else toast.info(postDecision.toast.message);
            if (postDecision.action === "block") {
              attempt.importReplacementRequired = true;
              return;
            }
          }
          attempt.importReplacementRequired = false;
          attempt.importsCommitted = true;
        }

        if (!attempt.attachments) {
          const resolvedUploads = hasDeferredUploads ? await prepareDeferredUploads() : uploadedAttachments;
          if (!resolvedUploads || resolvedUploads.length !== attachmentSnapshot.length) {
            throw new Error(promptAttachmentUploadError ?? "Wait for attachments to finish uploading.");
          }
          const uploadById = new Map(
            attachmentSnapshot.map((draft, index) => [draft.id, resolvedUploads[index]] as const),
          );
          attempt.attachments = submittedDocument.atoms.map((atom) => {
            const attachment = uploadById.get(atom.id);
            if (!attachment) throw new Error(`Attachment ${atom.id} could not be joined to its upload.`);
            return { ...attachment, insertAt: mentionSerialization.mapIndex(atom.insertAt) };
          });
        }

        if (!attempt.agentMessageAccepted && !attempt.briefPlanned) {
          setPromptDocument(createPromptDocument());
          persistDraft("");
          composerMentions.clearMentions();
          composerCleared = true;
          // The planner off sends this as today; the planner on keeps it for "Build my version".
          const outcome = await sendNewChatFirstTurn({
            prompt: messageBody,
            modelId: selectedModel,
            trendItemId: resolvedTrendItemId,
            message: buildNewTaskInitialMessageInput({
              taskId,
              body: effectiveAgentBody,
              provider: selectedProvider,
              model: effectiveModel,
              imageModel: defaultImageModel,
              reasoningEffort,
              attachments: attempt.attachments,
              skillIds: submission.skillIds,
              skillPlacements: submission.skillPlacements.map((placement) => ({
                ...placement,
                insertAt: mentionSerialization.mapIndex(placement.insertAt),
              })),
              appIds: submission.appIds,
            }),
            idempotencyKey: attempt.idempotencyKey,
          });
          if (outcome.kind === "planned") {
            attempt.briefPlanned = true;
            settleFirstSend(taskId, false);
          } else {
            attempt.sessionId = outcome.sessionId;
            attempt.held = outcome.held;
            attempt.agentMessageAccepted = true;
            settleFirstSend(taskId, attempt.held);
          }
          setPromptAttachments([]);
          clearExploreAttachments();
        }

        if (!attempt.projectMessageAttempted && postsProjectMessage({ held: attempt.held, freeMember })) {
          attempt.projectMessageAttempted = true;
          try {
            await createProjectMessage(project.id, { body: effectiveProjectBody, taskId });
          } catch (err) {
            toast.info(
              `Chat was created, but the project message did not save: ${err instanceof Error ? err.message : "unknown"}`,
            );
          }
        }
        setActiveTaskId(taskId);
        navigate(`/tasks/${encodeURIComponent(taskId)}`, {
          state: firstSendNavigationState(attempt.sessionId, attempt.held),
        });
      } catch (err) {
        // Only a definite refusal settles the create; otherwise it may exist, and keeps its key and type.
        if (humanCreate) unresolvedHumanCreate.settle(humanCreate, err);
        if (composerCleared) {
          setPromptDocument(draftSnapshot);
          persistDraft(draftSnapshot.text);
          composerMentions.restoreMentions(mentionSnapshot);
          window.requestAnimationFrame(() => editorRef.current?.focus());
        }
        // A lost session is not this composer's failure to report. The 401 handler in
        // auth-store has already retired it and is navigating to sign-in, so the only
        // thing left to decide here is whether to say anything at all — and saying
        // the server's wording is how "Authentication required" reached the user in
        // the first place. A 401 while `/auth/me` still answers leaves the user
        // signed in, so it is reported like any other failure.
        const sessionEnded = isSessionRejected(err) && !useAuthStore.getState().user;
        const talentRefused = talentMode.handleTalentSendError(err);
        // A teammate task starts no generation: its refusal is said as it is.
        const teammateSend = responsibility === "human" && talentMode.teammateId !== null;
        const showError = () => {
          const message = newChatStartErrorMessage(err);
          toast.error(teammateSend ? message : `Couldn't start generation: ${message}`);
        };
        // No model can run it: the Connect model sheet instead of the toast (catch path).
        if (!sessionEnded && !talentRefused && !connectGate.catchRefusal(err, [project, planner], showError)) {
          showError();
        }
      } finally {
        setSubmitting(false);
      }
    },
    [
      commitStagedImports,
      composerMentions.clearMentions,
      composerMentions.mentions,
      composerMentions.restoreMentions,
      composerMentions.serializeMentions,
      createTask,
      clearExploreAttachments,
      discardPromptAttachmentUpload,
      freeMember,
      exploreAttachments,
      getBlockingChipState,
      hasDeferredUploads,
      beginTabOwnedNavigation,
      persistTaskAgentModel,
      prepareDeferredUploads,
      promptAttachments,
      promptDocument,
      setPromptAttachments,
      uploadedAttachments,
      promptAttachmentUploadError,
      reasoningEffort,
      responsibility,
      defaultImageModel,
      effectiveModel,
      selectedModel,
      selectedProvider,
      setActiveTaskId,
      setPromptDocument,
      resolvedTrendItemId,
      talentMode.preferredTalentId,
      talentMode.teammate,
      talentMode.teammateId,
      talentMode.addTeammateToProject,
      talentMode.handleTalentSendError,
      talentSendReady,
      pinnedTaskTypeId,
      humanTaskType.resolveForSend,
      unresolvedHumanCreate.match,
      unresolvedHumanCreate.bind,
      unresolvedHumanCreate.markCreated,
      unresolvedHumanCreate.settle,
      humanWorkItemId,
      persistDraft,
      talentPlanner.cancel,
      talentPlanner.catalog,
      packSend,
      connectGate.catchRefusal,
    ],
  );
  const sendWithProject = useGatedSubmit(connectGate, submitWithProject);

  const handleModelChange = useCallback(
    (next: AgentModelId) => {
      setSelectedModel(next);
      persistModel(next);
    },
    [persistModel],
  );
  useNewTaskComposerEvents({
    editorRef,
    promptLength: prompt.length,
    setPrompt,
    persistPrompt: persistDraft,
    onModelPick: (pick) => {
      const model = pick.model as AgentModelId;
      if (getAgentProviderForModel(model) === pick.provider) handleModelChange(model);
    },
  });

  const handleFavoriteModelChange = useCallback(
    (next: AgentModelId) => {
      setSelectedModel(next);
      persistFavoriteModel(next);
    },
    [persistFavoriteModel],
  );

  // Fix-A.4 — pre-Send guard via shared helper. Halts Send when an
  // upload / capture is mid-flight; symmetric with PromptBar.
  const importBlocksSend = useCallback((): boolean => {
    const preSendDecision = decidePreSendImportGuard(getBlockingChipState(RECENTS_DRAFT_KEY));
    if (preSendDecision.action !== "block") return false;
    if (preSendDecision.toast.tone === "success") toast.success(preSendDecision.toast.message);
    else if (preSendDecision.toast.tone === "error") toast.error(preSendDecision.toast.message);
    else toast.info(preSendDecision.toast.message);
    return true;
  }, [getBlockingChipState]);

  const handleSubmit = useCallback(async () => {
    // The Send button and Cmd/Ctrl+Enter share one readiness rule. A second, hand-kept list here
    // drifted from it: the shortcut ran a submit attempt in states where Send was disabled.
    if (signedOut) {
      signedOutComposer.start();
      return;
    }
    if (!canSubmit || !selectedProject) return;
    // Planner mode (#5162): the first message waits here while the two questions are answered; only
    // "Send to matching" sends it.
    if (talentPlanner.state) return;
    // A request with words: the Planner starts its description from them.
    if (talentPlanner.available && prompt.trim()) {
      talentPlanner.start(prompt.trim());
      return;
    }
    if (importBlocksSend()) return;
    await sendWithProject(selectedProject);
  }, [
    canSubmit,
    importBlocksSend,
    prompt,
    selectedProject,
    signedOut,
    signedOutComposer,
    sendWithProject,
    talentPlanner.available,
    talentPlanner.state,
    talentPlanner.start,
  ]);
  useEffect(() => {
    plannerSwitchOffRef.current = () => {
      // Today's flow, with today's pre-send guard.
      if (selectedProject && !importBlocksSend()) void sendWithProject(selectedProject);
    };
  }, [importBlocksSend, selectedProject, sendWithProject]);
  const plannerState = talentPlanner.state;
  // Send opens the Planner as its own page (`?planner=1`); Back returns to this composer.
  const leavePlanner = useTalentPlannerRoute(plannerState !== null, talentPlanner.cancel);
  const { catalog: plannerTypes, trial: plannerTrial } = talentPlanner;
  const sendPlannerToTalents = useCallback(
    (next: PlannerSendNext) => {
      if (!selectedProject || !plannerState?.typeId || importBlocksSend()) return;
      const type = plannerTypes.find((candidate) => candidate.id === plannerState.typeId) ?? null;
      void sendWithProject(selectedProject, {
        taskTypeId: plannerState.typeId,
        description: plannerState.description,
        destination: (taskId) => plannerSendDestination(next, { taskId, type, trial: plannerTrial }),
      });
    },
    [importBlocksSend, plannerState, plannerTrial, plannerTypes, selectedProject, sendWithProject],
  );

  const handleCreateProject = useCallback(
    async (input: ProjectCreateInput) => {
      setCreatingBusy(true);
      try {
        const project = await createProject(input);
        setCreatingProject(false);
        setSelectedProjectId(project.id);
        setActiveProjectId(project.id);
        rememberLastProject(project.id);
        const body = prompt.trim();
        // Planner mode (#5162): the new project's first Talent message waits for the two questions too.
        if (body || promptDocument.atoms.length > 0 || exploreAttachments.length > 0) {
          if (talentPlanner.available && !talentPlanner.state && body) talentPlanner.start(body);
          else await sendWithProject(project);
        }
      } catch (err) {
        toast.error(`Couldn't create project: ${err instanceof Error ? err.message : "unknown"}`);
      } finally {
        setCreatingBusy(false);
      }
    },
    [
      createProject,
      exploreAttachments.length,
      prompt,
      promptDocument.atoms.length,
      setActiveProjectId,
      sendWithProject,
      talentPlanner.available,
      talentPlanner.state,
      talentPlanner.start,
    ],
  );

  const { onMentionKeyDown, refreshMentionTokens } = composerMentions;
  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (onMentionKeyDown(event)) return;
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        void handleSubmit();
      }
    },
    [handleSubmit, onMentionKeyDown],
  );

  const openPromptFilePicker = useCallback(() => fileInputRef.current?.click(), []);
  const handleVoiceError = useCallback((message: string) => toast.error(message), []);
  const handleCreatePanelClose = useCallback(() => {
    if (!creatingBusy) setCreatingProject(false);
  }, [creatingBusy]);
  const renderImportMenu = useCallback(
    (placement: "top-start" | "bottom-end") =>
      signedOut ? null : (
        <ImportMenu
          placement={placement}
          triggerStyle="icon-only"
          triggerIcon="plus"
          triggerLoading={promptAttachmentsUploading}
          disabled={submitting}
          onSelectCodeFolder={importPicker.pickCodeFolder}
          onSelectPromptFiles={openPromptFilePicker}
        />
      ),
    [importPicker.pickCodeFolder, openPromptFilePicker, promptAttachmentsUploading, signedOut, submitting],
  );
  const editorNode = (
    <div className="relative">
      {voiceAnalyser ? (
        <VoiceEqualizer
          analyser={voiceAnalyser}
          className="pointer-events-none absolute left-px top-0 z-10 h-full w-[calc(100%-2px)] text-muted-foreground"
        />
      ) : null}
      <ComposerChipRow
        explore={exploreAttachments}
        disabled={submitting}
        onRemoveExplore={(attachment) => removeExploreAttachment(attachment.kind, attachment.ref)}
      />
      <PromptComposerEditor
        ref={editorRef}
        document={promptDocument}
        onDocumentChange={(nextDocument, selection) => {
          setPromptDocument(nextDocument);
          persistDraft(nextDocument.text);
          refreshMentionTokens(nextDocument.text, selection.end);
          if (submissionAttemptRef.current?.fingerprint) submissionAttemptRef.current = null;
        }}
        onCutAtoms={removePromptAttachmentRecords}
        renderAtom={(id) => {
          const draft = promptAttachmentById[id];
          if (!draft) return null;
          return (
            <PromptAttachmentAtom
              draft={draft}
              disabled={submitting}
              {...(promptAttachmentUploadStates[id] ? { uploadState: promptAttachmentUploadStates[id] } : {})}
              onRetryUpload={retryPromptAttachmentUpload}
              onRemove={removePromptAttachment}
              onAnnotate={setAnnotatingId}
              onPreview={setPreviewTarget}
            />
          );
        }}
        // Signed out there is nothing to upload to: pasted files and long text stay plain text or are ignored.
        {...(signedOut
          ? {}
          : {
              onPasteFiles: composerPaste.onPasteFiles,
              onDropFiles: addPromptAttachments,
              onPasteText: keyPaste.onPasteText,
              onDropText: composerPaste.onDropText,
            })}
        onKeyDown={handleKeyDown}
        onSelectionChange={(selection) => refreshMentionTokens(prompt, selection.end)}
        {...(composerMentions.ariaProps ?? {})}
        {...(mobileComposer ? { enterKeyHint: "enter" as const } : {})}
        // `locked` below already blocks the composer while a submit is in
        // flight. Repeating `submitting` here would only add the refused
        // paint (`cursor-not-allowed`) under the pointer that just submitted.
        // The phone composer dictates in its action row and keeps the prompt
        // readable above it, so dictation only locks it there instead of
        // greying it out as the desktop overlay does.
        disabled={(voiceBusy && !mobileComposer) || noEditableProjects}
        locked={submitting || (voiceBusy && mobileComposer)}
        placeholder={resolveComposerPlaceholder({
          mobileComposer,
          composerFocused,
          voiceBusy,
          noEditableProjects,
          ...freeNoProject.placeholder,
          talent: responsibility === "human",
          rotatingExample: PROMPT_EXAMPLES[exampleIndex] ?? PROMPT_EXAMPLES[0],
        })}
        ariaLabel="New chat prompt"
        className={cn(
          "px-1 py-1",
          composerCollapsed && "truncate whitespace-nowrap",
          voiceAnalyser && "opacity-0",
          // Locked, the prompt drops out of the phone's 16px editable floor
          // (index.css) and, when empty, loses its caret line; dictation keeps
          // both, so the text does not shrink and the composer holds its height.
          voiceBusy && mobileComposer && "min-h-8.5 text-base leading-relaxed",
        )}
        heightClassName={
          mobileComposer
            ? collapsed
              ? "min-h-0 max-h-10"
              : MOBILE_COMPOSER_EDITOR_MAX_HEIGHT_CLASS
            : DESKTOP_COMPOSER_HEIGHT_CLASS
        }
        {...(composerCollapsed
          ? { placeholderClassName: "top-1/2 -translate-y-1/2 truncate text-muted-foreground/70" }
          : {})}
      />
      {composerMentions.menuOpen ? (
        <ComposerMentionMenu
          suggestions={composerMentions.suggestions}
          activeIndex={composerMentions.navigation.activeIndex}
          onActiveIndexChange={composerMentions.navigation.setActiveIndex}
          onSelect={composerMentions.selectMention}
          onToggleModels={composerMentions.toggleModels}
        />
      ) : null}
    </div>
  );
  const editorAuxNode = useMemo(
    () => (
      <>
        <PromptAttachmentStatusAnnouncer drafts={promptAttachments} uploadStates={promptAttachmentUploadStates} />
        {/* A failed attachment keeps Send disabled; say why on every composer variant. */}
        {promptAttachmentUploadError ? (
          <ComposerStatusLine
            mobile={false}
            blocking
            text={attachmentBlockedText(promptAttachmentUploadError)}
            error={promptAttachmentUploadError}
          />
        ) : null}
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
      </>
    ),
    [
      annotatingId,
      previewTarget,
      promptAttachmentUploadError,
      promptAttachmentUploadStates,
      promptAttachments,
      setPromptAttachmentMask,
    ],
  );
  const projectSelectorNode = useMemo(
    () =>
      signedOut ? null : (
        <ComposerProjectPicker
          // Only the desktop and tablet toolbars show this chip; the phone row has the settings card.
          mobile={false}
          layout={mobileFloating ? "floating" : "toolbar"}
          open={projectSheetOpen}
          onOpenChange={setProjectSheetOpen}
          projects={promptProjects}
          selectedProject={selectedProject}
          loading={projectsLoading}
          disabled={
            submitting ||
            creatingBusy ||
            projectSelectionLocked ||
            (editableProjects.length === 0 && !noEditableProjects)
          }
          createDisabled={freeMember}
          onSelect={handleProjectChange}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            editorRef.current?.focus();
          }}
        />
      ),
    [
      freeMember,
      creatingBusy,
      editableProjects.length,
      handleProjectChange,
      mobileFloating,
      noEditableProjects,
      projectSelectionLocked,
      projectSheetOpen,
      projectsLoading,
      promptProjects,
      selectedProject,
      signedOut,
      submitting,
    ],
  );

  const openAddSheet = useCallback(() => setAddSheetOpen(true), []);
  const mobileAddButton = useMemo(
    () => (
      <MobileComposerAddButton
        busy={promptAttachmentsUploading}
        disabled={submitting || noEditableProjects}
        expanded={!composerCollapsed}
        onOpen={openAddSheet}
      />
    ),
    [composerCollapsed, noEditableProjects, openAddSheet, promptAttachmentsUploading, submitting],
  );

  const mobileAddDrawer = useMemo(
    () => (
      <MobileComposerAddDrawer
        open={addSheetOpen}
        onOpenChange={setAddSheetOpen}
        onAttachFile={openPromptFilePicker}
        onLinkCodeFolder={importPicker.pickCodeFolder}
        onCloseFocus={focusEditor}
      />
    ),
    [addSheetOpen, focusEditor, importPicker.pickCodeFolder, openPromptFilePicker],
  );
  const mobileSettingsRow = useMemo(
    () => (
      <>
        {showResponsibilitySwitch ? (
          <ComposerResponsibilityMenu
            value={talentMode.responsibility}
            onChange={talentMode.changeResponsibility}
            disabled={submitting || talentMode.talentSwitchLocked}
            look="chip"
          />
        ) : null}
        <ComposerSettingsCard
          talentMode={talentMode}
          open={settingsCardOpen}
          onOpenChange={setSettingsCardOpen}
          disabled={submitting || creatingBusy}
          editorRef={editorRef}
          project={{
            projects: promptProjects,
            selected: selectedProject,
            lockReason: projectSelectionLocked
              ? "Remove the attachments to change the project."
              : editableProjects.length === 0 && !noEditableProjects
                ? "Loading projects…"
                : null,
            createDisabled: freeMember,
            onChange: handleProjectChange,
          }}
          model={effectiveModel}
          favoriteModel={favoriteModel}
          defaultImageModel={defaultImageModel}
          defaultVideoModel={defaultVideoModel}
          modelGroups={mobileModelGroups}
          onModelChange={handleModelChange}
          onFavoriteModelChange={handleFavoriteModelChange}
          onDefaultImageModelChange={setDefaultImageModel}
          onDefaultVideoModelChange={setDefaultVideoModel}
          reasoningEffort={reasoningEffort}
          fixedReasoningEffort={fixedReasoningEffort}
          onReasoningEffortChange={persistReasoningEffort}
          contextStats={contextStats}
        />
      </>
    ),
    [
      contextStats,
      creatingBusy,
      defaultImageModel,
      defaultVideoModel,
      editableProjects.length,
      effectiveModel,
      favoriteModel,
      fixedReasoningEffort,
      freeMember,
      handleFavoriteModelChange,
      handleModelChange,
      handleProjectChange,
      mobileModelGroups,
      noEditableProjects,
      persistReasoningEffort,
      projectSelectionLocked,
      promptProjects,
      reasoningEffort,
      selectedProject,
      setDefaultImageModel,
      setDefaultVideoModel,
      settingsCardOpen,
      showResponsibilitySwitch,
      submitting,
      talentMode,
    ],
  );

  const mobileComposerProps = useMemo(
    () => ({
      collapsed,
      voiceBusy,
      canSubmit,
      submitting,
      noEditableProjects,
      pendingVoiceStart,
      projectId: selectedProjectId,
      editorRef,
      editorNode,
      editorAuxNode,
      addButton: mobileAddButton,
      mobileAddDrawer,
      settingsRow: mobileSettingsRow,
      handleSubmit,
      handleVoiceTranscript,
      setCollapsed,
      setPendingVoiceStart,
      setVoiceBusy,
    }),
    [
      canSubmit,
      collapsed,
      editorAuxNode,
      editorNode,
      handleSubmit,
      handleVoiceTranscript,
      mobileAddButton,
      mobileAddDrawer,
      mobileSettingsRow,
      noEditableProjects,
      pendingVoiceStart,
      selectedProjectId,
      setCollapsed,
      submitting,
      voiceBusy,
    ],
  );

  return (
    <>
      <section
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onFocus={handleComposerFocus}
        onBlur={handleComposerBlur}
        onPointerDown={handleComposerPointerDown}
        data-composer-glow={mobileComposer ? "" : undefined}
        {...(mobileComposer ? { [MOBILE_COMPOSER_SURFACE_ATTR]: "" } : {})}
        className={cn(
          // `cn-composer`: the style marker (maia.css reshapes the desktop surface).
          "cn-composer relative border border-input transition-colors",
          mobileComposer ? "bg-background dark:bg-background" : "bg-input/20 dark:bg-input/30",
          composerCollapsed && !voiceBusy
            ? mobileComposerSurfaceClass(true)
            : mobileComposer
              ? mobileComposerSurfaceClass(false)
              : "rounded-md p-2.5",
          "focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20",
          dragActive && "border-foreground bg-accent-muted/40",
          className,
        )}
        aria-label="Start generation"
      >
        <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFilesSelected} />
        <input
          ref={importPicker.codeFolderInputRef}
          type="file"
          multiple
          // @ts-expect-error webkitdirectory is widely supported but not in the lib types.
          webkitdirectory=""
          className="hidden"
          onChange={importPicker.onCodeFolderInputChange}
        />
        {dragActive && (
          <div className="pointer-events-none absolute inset-3 z-20 flex items-center justify-center rounded-lg border border-dashed border-foreground bg-card/90 text-sm font-medium text-foreground shadow-md">
            Drop files to add them to {selectedProject?.name ?? "this project"}
          </div>
        )}
        <div className="flex w-full flex-col gap-3">
          <ImportChipsRow taskKey={RECENTS_DRAFT_KEY} className="flex flex-wrap items-center gap-1.5 px-1" />
          <HomeImportStatus {...homeImport} />
          <PlannerStartProgress />
          {responsibility === "human" && humanWorkItemId ? (
            <p className="text-xs text-muted-foreground">
              Linked to your saved task. This brief keeps its task details and history.
            </p>
          ) : null}
          {packSend ? null : <HumanUnavailableNotice talentMode={talentMode} />}
          {/* Without a talent plan, only a vetted expert pick needs the plan row; a teammate sends as is. */}
          {!packSend && (talentSendBlocked || expertNeedsPlan) ? (
            <TalentSendGuidance
              linkedProject={talentLinkedProject}
              canSendTalentTasks={talentMode.canSendTalentTasks}
              projectLocked={projectSelectionLocked}
              onSelectProject={setSelectedProjectId}
              settingUp={homeImport.settingUpTalent}
            />
          ) : null}
          {trialPaused ? <TrialDailyUsedNotice used={trialPaused} taskId={null} showDay className="mb-0" /> : null}
          {freeNoProject.notice}
          {responsibility === "human" ? (
            <TeammateAccessHint talentMode={talentMode} projectName={selectedProject?.name ?? null} />
          ) : null}
          {responsibility === "human" && !talentMode.teammate && !packSend && !talentPlanner.available ? (
            <HumanTaskTypeSelect
              taskType={humanTaskType}
              disabled={
                submitting ||
                unresolvedHumanCreate.lockedFor({
                  projectId: selectedProject?.id ?? null,
                  preferredTalentId: talentMode.preferredTalentId,
                  workItemId: humanWorkItemId,
                })
              }
            />
          ) : null}
          {mobileComposer ? (
            <MobileNewChatComposer {...mobileComposerProps} />
          ) : inlinePhoneComposer ? (
            <MobileInlineNewChatComposer
              editorRef={editorRef}
              editorNode={editorNode}
              editorAuxNode={editorAuxNode}
              talentMode={talentMode}
              showResponsibilitySwitch={showResponsibilitySwitch}
              model={effectiveModel}
              modelGroups={mobileModelGroups}
              reasoningEffort={reasoningEffort}
              fixedReasoningEffort={fixedReasoningEffort}
              favoriteModel={favoriteModel}
              defaultImageModel={defaultImageModel}
              defaultVideoModel={defaultVideoModel}
              projects={promptProjects}
              selectedProjectId={selectedProjectId}
              projectsDisabled={projectSelectionLocked || editableProjects.length === 0}
              createProjectDisabled={freeMember}
              hideProjectPicker={signedOut}
              {...(signedOutComposer.startLabel ? { sendLabel: signedOutComposer.startLabel } : {})}
              addControl={renderImportMenu("bottom-end")}
              voiceControl={
                signedOut ? null : (
                  <VoicePromptControl
                    composerRef={editorRef}
                    projectId={selectedProjectId}
                    onTranscriptAtSelection={handleVoiceTranscript}
                    onBusyChange={setVoiceBusy}
                    onRecordingChange={setVoiceAnalyser}
                    onError={handleVoiceError}
                    disabled={submitting || noEditableProjects}
                    hideDeviceSelector
                  />
                )
              }
              voiceBusy={voiceBusy}
              settingsDisabled={submitting || creatingBusy}
              canSubmit={canSubmit}
              submitting={submitting}
              onModelChange={handleModelChange}
              onReasoningEffortChange={persistReasoningEffort}
              onFavoriteModelChange={handleFavoriteModelChange}
              onDefaultImageModelChange={setDefaultImageModel}
              onDefaultVideoModelChange={setDefaultVideoModel}
              onProjectChange={handleProjectChange}
              onCreateProject={() => handleProjectChange(NEW_PROJECT_SENTINEL)}
              onSubmit={handleSubmit}
            />
          ) : (
            <div className="flex flex-col gap-2">
              {editorNode}
              {editorAuxNode}
              {/* The container wraps the toolbar so the toolbar itself can answer the query. */}
              <div className="@container/prompt-toolbar">
                <div
                  data-composer-toolbar=""
                  // One aligned row: controls left, actions right. The project name truncates
                  // before anything wraps; only a toolbar narrower than 42rem wraps, and then the
                  // actions take their own right-aligned row instead of centering against two
                  // rows of controls (the crooked footer on /recents).
                  className="flex flex-nowrap items-center justify-between gap-2 not-phone:@max-2xl/prompt-toolbar:flex-wrap"
                >
                  <div
                    className={cn(
                      // A long project picked in Human mode stays selected when switching back to
                      // Agent, so its name is the part that gives way.
                      "flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 not-phone:@max-2xl/prompt-toolbar:basis-full",
                      mobileFloating &&
                        "gap-1 overflow-x-auto [scrollbar-width:none] not-phone:gap-1.5 not-phone:overflow-visible",
                    )}
                  >
                    {mobileFloating && !voiceBusy ? (
                      <span className="shrink-0 not-phone:hidden">{renderImportMenu("top-start")}</span>
                    ) : null}
                    <div className={cn("contents", composerCollapsed && "hidden")}>
                      <ComposerResponsibilitySlot
                        talentMode={talentMode}
                        projectName={selectedProject?.name ?? null}
                        showSwitch={showResponsibilitySwitch}
                        projectSelector={projectSelectorNode}
                        submitting={submitting}
                        creatingBusy={creatingBusy}
                        agentControl={
                          <AgentModelSelector
                            model={effectiveModel}
                            favoriteModel={favoriteModel}
                            reasoningEffort={reasoningEffort}
                            onModelChange={handleModelChange}
                            onFavoriteModelChange={handleFavoriteModelChange}
                            onReasoningEffortChange={persistReasoningEffort}
                            disabled={submitting || creatingBusy}
                            compact
                            showImageModel
                            showVideoModel
                          />
                        }
                      />
                      {responsibility === "agent" && shouldShowContextWindowStats(contextStats) ? (
                        <ContextWindowStatsButton stats={contextStats} />
                      ) : null}
                    </div>
                  </div>
                  <div
                    data-composer-actions=""
                    className={cn(
                      "ml-auto flex shrink-0 items-center gap-2",
                      mobileFloating && "gap-1 not-phone:gap-2",
                    )}
                  >
                    {voiceBusy ? null : (
                      <span className={cn(mobileFloating && "hidden not-phone:inline-flex")}>
                        {renderImportMenu("bottom-end")}
                      </span>
                    )}
                    {signedOut ? null : (
                      <VoicePromptControl
                        composerRef={editorRef}
                        projectId={selectedProjectId}
                        onTranscriptAtSelection={handleVoiceTranscript}
                        onBusyChange={setVoiceBusy}
                        onRecordingChange={setVoiceAnalyser}
                        onError={handleVoiceError}
                        disabled={submitting || noEditableProjects}
                      />
                    )}
                    {exploreBlockingReason ? (
                      <span className="max-w-52 text-right text-xs text-muted-foreground" role="status">
                        {exploreBlockingReason}
                      </span>
                    ) : null}
                    {voiceBusy ? null : (
                      <Button
                        onClick={handleSubmit}
                        disabled={!canSubmit}
                        size="composer"
                        className={cn(composerCollapsed && "hidden")}
                        aria-label={signedOutComposer.startLabel ?? NEW_TASK_SUBMIT_ARIA_LABEL}
                        aria-description={exploreBlockingReason ?? undefined}
                        title={exploreBlockingReason ?? undefined}
                      >
                        <span>{signedOutComposer.startLabel ?? NEW_TASK_SUBMIT_LABEL}</span>
                        {submitting ? (
                          <span className="size-3.5 rounded-full border-2 border-white border-t-transparent animate-spin" />
                        ) : (
                          <ScopedIcon lucide={ArrowRight} hugeicons={ArrowRight02Icon} className="size-3.5" />
                        )}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
        <HomeImportDialog {...homeImport} />
        <ProjectCreatePanel
          open={creatingProject}
          busy={creatingBusy}
          onClose={handleCreatePanelClose}
          onSubmit={handleCreateProject}
        />
      </section>
      {plannerState ? (
        <TalentPlannerPage
          project={selectedProject}
          planner={talentPlanner}
          state={plannerState}
          catalog={talentPlanner.catalog}
          preferredTalentName={
            talentMode.talents.find((talent) => talent.id === talentMode.preferredTalentId)?.name ?? null
          }
          files={promptAttachments.map((draft) => ({
            id: draft.id,
            name: draft.file?.name ?? draft.existing?.name ?? "file",
          }))}
          sending={submitting}
          trial={talentPlanner.trial}
          startsOnHold={talentPlanner.startsOnHold}
          onAddFiles={openPromptFilePicker}
          onSend={sendPlannerToTalents}
          onLeave={leavePlanner}
          onDropFiles={addPromptAttachments}
        />
      ) : null}
      <ConnectModelSheet {...connectGate.sheet} />
      {keyPaste.dialog}
    </>
  );
}
