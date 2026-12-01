import { type RefObject, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
import { type ComposerMention, deserializeComposerMentions, serializeComposerMentions } from "../../lib/chat-mentions";
import { useAgentDraftStore } from "../../stores/agent-draft-store";
import { useAuthStore } from "../../stores/auth-store";
import { useComposerAttachmentDraftsStore } from "../../stores/composer-attachment-drafts-store";
import { createPromptDocument, type PromptDocument, type PromptDocumentAtom } from "./prompt-document";
import { useDraftOwner } from "./use-draft-owner";

/** Where the attachments filed under `key` sit in the text; only atoms whose draft is still attached. */
function storedAtoms(key: string): PromptDocumentAtom[] {
  const entry = useComposerAttachmentDraftsStore.getState().entries[key];
  if (!entry) return [];
  const ids = new Set(entry.drafts.map((draft) => draft.id));
  return entry.atoms.filter((atom) => ids.has(atom.id));
}

export interface ComposerDraft {
  promptDocument: PromptDocument;
  /** The latest document, readable from callbacks without a re-render. */
  promptDocumentRef: RefObject<PromptDocument>;
  setPromptDocument: (update: SetStateAction<PromptDocument>) => void;
  /** Mentions picked from the "@" menu; they belong to the draft as much as its text. */
  mentions: ComposerMention[];
  /** The latest mentions, readable from callbacks without a re-render. */
  mentionsRef: RefObject<ComposerMention[]>;
  setMentions: (update: SetStateAction<ComposerMention[]>) => void;
}

/** A stored draft is wire text: its mention tokens come back as `@Name` plus the picked mentions. */
function readComposerDraft(taskId: string | null | undefined): { text: string; mentions: ComposerMention[] } {
  return deserializeComposerMentions(taskId ? useAgentDraftStore.getState().readDraft(taskId) : "");
}

/**
 * The chat composer's document and picked mentions, backed by the task's persisted draft.
 *
 * Every edit is written to the draft store as it happens, not on unmount: a
 * manual refresh, a crash, a closed tab, or a phone killing the backgrounded app
 * runs no cleanup, so only an already-written draft survives it. The draft is
 * stored in wire form (picked `@Name`s as mention tokens), so a reload keeps
 * real tags. Sending clears the composer through the same setter, which retires
 * the draft; a failed send restores the text, which rewrites it.
 *
 * `onEdit` runs before each edit is applied (the composer drops a pending
 * attachment caret there).
 *
 * The places of inline attachments are kept the same way, under `attachmentKey`
 * (from useComposerAttachmentKey) beside the attachments themselves in the
 * attachment drafts store, so a remounted composer shows them where they were.
 */
export function useComposerDraft(
  taskId: string | null | undefined,
  onEdit: (() => void) | undefined,
  attachmentKey: string,
): ComposerDraft {
  const draftTaskIdRef = useRef(taskId);
  const attachmentKeyRef = useRef(attachmentKey);
  const [initialDraft] = useState(() => readComposerDraft(taskId));
  const [promptDocument, setPromptDocumentState] = useState(() =>
    createPromptDocument(initialDraft.text, storedAtoms(attachmentKey)),
  );
  const [mentions, setMentionsState] = useState(initialDraft.mentions);
  const promptDocumentRef = useRef(promptDocument);
  const mentionsRef = useRef(mentions);
  const onEditRef = useRef(onEdit);
  onEditRef.current = onEdit;

  const writeDraft = useCallback(() => {
    const currentTaskId = draftTaskIdRef.current;
    if (currentTaskId) {
      const wire = serializeComposerMentions(promptDocumentRef.current.text, mentionsRef.current).text;
      useAgentDraftStore.getState().setDraft(currentTaskId, wire);
    }
    useComposerAttachmentDraftsStore.getState().setAtoms(attachmentKeyRef.current, promptDocumentRef.current.atoms);
  }, []);

  const setPromptDocument = useCallback(
    (update: SetStateAction<PromptDocument>) => {
      const next = typeof update === "function" ? update(promptDocumentRef.current) : update;
      onEditRef.current?.();
      promptDocumentRef.current = next;
      setPromptDocumentState(next);
      writeDraft();
    },
    [writeDraft],
  );

  const setMentions = useCallback(
    (update: SetStateAction<ComposerMention[]>) => {
      const next = typeof update === "function" ? update(mentionsRef.current) : update;
      if (next === mentionsRef.current) return;
      mentionsRef.current = next;
      setMentionsState(next);
      writeDraft();
    },
    [writeDraft],
  );

  // The composer stays mounted while the user switches chats. Each chat's draft
  // is already stored as it was typed, so a switch loads the next chat's draft —
  // an empty one included, or one chat's text would be saved under the other —
  // and its mentions with it, so a tag picked in one chat never rides into another.
  // A composer that had no chat yet keeps what was typed — it is newer than any
  // saved draft — and files it under the chat it now belongs to.
  // Attachments added before the chat existed move with the text.
  useEffect(() => {
    const previousTaskId = draftTaskIdRef.current;
    const previousAttachmentKey = attachmentKeyRef.current;
    if (previousTaskId === taskId && previousAttachmentKey === attachmentKey) return;
    draftTaskIdRef.current = taskId;
    attachmentKeyRef.current = attachmentKey;
    if (!previousTaskId) {
      useComposerAttachmentDraftsStore.getState().moveEntry(previousAttachmentKey, attachmentKey);
    }
    const current = promptDocumentRef.current;
    const typedBeforeChat = !previousTaskId && (current.text.trim() !== "" || current.atoms.length > 0);
    if (typedBeforeChat) {
      writeDraft();
      return;
    }
    const draft = readComposerDraft(taskId);
    mentionsRef.current = draft.mentions;
    setMentionsState(draft.mentions);
    const next = createPromptDocument(draft.text, storedAtoms(attachmentKey));
    if (previousTaskId || next.text || next.atoms.length > 0) setPromptDocument(next);
  }, [taskId, attachmentKey, setPromptDocument, writeDraft]);

  // The account behind this tab can change while the composer stays mounted:
  // another tab can start an impersonation and this tab adopts it without a
  // navigation. The draft on screen then belongs to the account that left, so
  // it is dropped and the new account's own draft is read — the handoff put it
  // back in the ordinary key. The reset runs before the browser can hand this
  // tab a keystroke, so no edit can write the old account's words under the new
  // account.
  const ownerId = useAuthStore((s) => s.user?.id ?? null);
  const readOwnerDraft = useCallback(() => readComposerDraft(taskId), [taskId]);
  const applyOwnerDraft = useCallback(
    (draft: { text: string; mentions: ComposerMention[] }) => {
      mentionsRef.current = draft.mentions;
      setMentionsState(draft.mentions);
      // The draft is put on screen without being written back. The store already
      // holds it, and a read that comes back empty — the account behind the tab
      // is still being replaced, so the ownership check denies the read — must
      // not retire the draft the handoff just restored for the account coming
      // back.
      onEditRef.current?.();
      const next = createPromptDocument(draft.text, storedAtoms(attachmentKey));
      promptDocumentRef.current = next;
      setPromptDocumentState(next);
    },
    [attachmentKey],
  );
  useDraftOwner(ownerId, readOwnerDraft, applyOwnerDraft);

  return { promptDocument, promptDocumentRef, setPromptDocument, mentions, mentionsRef, setMentions };
}
