import { type RefObject, useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import {
  NEW_TASK_MODEL_PICK_EVENT,
  NEW_TASK_PROMPT_FILL_EVENT,
  NEW_TASK_PROMPT_FOCUS_EVENT,
  type NewTaskModelPick,
  readNewTaskModelPick,
  readNewTaskPromptFillText,
} from "../../lib/new-task-prompt-events";
import { buildTrendCopyPrompt } from "../../lib/trend-copy-prompt";
import { type ComposerExploreAttachment, useComposerAttachmentStore } from "../../stores/composer-attachment-store";
import type { PromptComposerEditorHandle } from "./PromptComposerEditor";

export interface ExploreSubmissionPayload {
  text: string;
  skillIds: string[];
  skillPlacements: Array<{ skillId: string; versionId?: string; insertAt: number }>;
  appIds: string[];
}

export function unconnectedExploreAttachments(
  attachments: readonly ComposerExploreAttachment[],
): ComposerExploreAttachment[] {
  return attachments.filter(
    (attachment) => (attachment.kind === "app" || attachment.kind === "skill") && attachment.meta.connected === false,
  );
}

export function exploreAttachmentBlockingReason(attachments: readonly ComposerExploreAttachment[]): string | null {
  const first = unconnectedExploreAttachments(attachments)[0];
  return first ? `Connect ${first.title} or remove it` : null;
}

export function buildExploreSubmissionPayload({
  text,
  attachments,
  skillIds = [],
  skillPlacements = [],
  appIds = [],
}: {
  text: string;
  attachments: readonly ComposerExploreAttachment[];
  skillIds?: readonly string[];
  skillPlacements?: readonly { skillId: string; versionId?: string; insertAt: number }[];
  appIds?: readonly string[];
}): ExploreSubmissionPayload {
  let expandedText = text;
  const nextSkillIds = [...skillIds];
  const nextSkillPlacements = [...skillPlacements];
  const nextAppIds = [...appIds];
  for (const attachment of attachments) {
    if (attachment.kind === "project") {
      const reference = buildTrendCopyPrompt({ id: attachment.ref, title: attachment.title });
      expandedText = expandedText.trim() ? `${expandedText.trim()}\n\n${reference}` : reference;
    } else if (attachment.kind === "skill" || attachment.kind === "prompt") {
      if (!nextSkillIds.includes(attachment.ref)) nextSkillIds.push(attachment.ref);
      if (!nextSkillPlacements.some((placement) => placement.skillId === attachment.ref)) {
        nextSkillPlacements.push({
          skillId: attachment.ref,
          ...(attachment.meta.versionId ? { versionId: attachment.meta.versionId } : {}),
          insertAt: text.length,
        });
      }
    } else if (
      attachment.meta.appKind === "mcp" &&
      attachment.meta.connected &&
      attachment.meta.installationId &&
      !nextAppIds.includes(attachment.meta.installationId)
    ) {
      nextAppIds.push(attachment.meta.installationId);
    }
  }
  return { text: expandedText, skillIds: nextSkillIds, skillPlacements: nextSkillPlacements, appIds: nextAppIds };
}

export const EXPLORE_CONNECT_REQUEST_EVENT = "explore-connect-request";

export function requestExploreConnection(attachment: ComposerExploreAttachment, target: EventTarget = window): void {
  target.dispatchEvent(new CustomEvent(EXPLORE_CONNECT_REQUEST_EVENT, { detail: attachment }));
}

export function useExploreAttachments() {
  const attachments = useComposerAttachmentStore((state) => state.explore);
  const removeStored = useComposerAttachmentStore((state) => state.removeExplore);
  const queue = useComposerAttachmentStore((state) => state.queue);
  const clear = useComposerAttachmentStore((state) => state.clearExplore);
  const unconnected = useMemo(() => unconnectedExploreAttachments(attachments), [attachments]);
  const remove = useCallback(
    (kind: ComposerExploreAttachment["kind"], ref: string) => {
      const attachment = attachments.find((entry) => entry.kind === kind && entry.ref === ref);
      if (!attachment) return;
      removeStored(kind, ref);
      toast(`Removed ${attachment.title} from your message`, {
        action: { label: "Undo", onClick: () => queue(attachment) },
      });
    },
    [attachments, queue, removeStored],
  );
  return {
    attachments,
    remove,
    clear,
    unconnected,
    blockingReason: exploreAttachmentBlockingReason(unconnected),
  };
}

export function useNewTaskComposerEvents({
  editorRef,
  promptLength,
  setPrompt,
  persistPrompt,
  onModelPick,
}: {
  editorRef: RefObject<PromptComposerEditorHandle | null>;
  promptLength: number;
  setPrompt: (text: string) => void;
  persistPrompt: (text: string) => void;
  onModelPick: (pick: NewTaskModelPick) => void;
}): void {
  const modelPickRef = useRef(onModelPick);
  modelPickRef.current = onModelPick;
  useEffect(() => {
    const focus = () => editorRef.current?.focus({ start: promptLength, end: promptLength });
    const fill = (event: Event) => {
      const text = readNewTaskPromptFillText(event);
      if (text === null) return;
      setPrompt(text);
      persistPrompt(text);
      window.requestAnimationFrame(focus);
    };
    const pick = (event: Event) => {
      const value = readNewTaskModelPick(event);
      if (value) modelPickRef.current(value);
    };
    window.addEventListener(NEW_TASK_PROMPT_FILL_EVENT, fill);
    window.addEventListener(NEW_TASK_PROMPT_FOCUS_EVENT, focus);
    window.addEventListener(NEW_TASK_MODEL_PICK_EVENT, pick);
    return () => {
      window.removeEventListener(NEW_TASK_PROMPT_FILL_EVENT, fill);
      window.removeEventListener(NEW_TASK_PROMPT_FOCUS_EVENT, focus);
      window.removeEventListener(NEW_TASK_MODEL_PICK_EVENT, pick);
    };
  }, [editorRef, persistPrompt, promptLength, setPrompt]);
}
