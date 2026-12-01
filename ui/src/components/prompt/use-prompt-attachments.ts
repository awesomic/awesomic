import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { reportUploadFailure } from "../../lib/upload-failure-report";
import {
  composerAttachmentKey,
  EMPTY_COMPOSER_ATTACHMENTS,
  EPHEMERAL_COMPOSER_KEY_PREFIX,
  taskIdFromComposerAttachmentKey,
  useComposerAttachmentDraftsStore,
} from "../../stores/composer-attachment-drafts-store";
import type { PromptAttachmentDraft } from "./ImageAttachmentControl";
import { clampIncomingFiles } from "./prompt-attachments";
import { abandonPromptAttachmentUploads } from "./use-prompt-attachment-uploads";

export interface PromptAttachments {
  promptAttachments: PromptAttachmentDraft[];
  promptAttachmentById: Readonly<Record<string, PromptAttachmentDraft>>;
  appendPromptAttachments: (incoming: PromptAttachmentDraft[]) => PromptAttachmentDraft[];
  setPromptAttachments: Dispatch<SetStateAction<PromptAttachmentDraft[]>>;
}

/**
 * The key a composer files its attachments under: the chat's, so they follow
 * the chat across composers, or one private to this composer before it has a chat.
 */
export function useComposerAttachmentKey(taskId: string | null | undefined): string {
  const instanceId = useId();
  return taskId ? composerAttachmentKey(taskId) : `${EPHEMERAL_COMPOSER_KEY_PREFIX}${instanceId}`;
}

/**
 * Retires a chatless composer's attachments — drafts, blob previews, running
 * uploads — once the composer is really gone. Its key is private to this mount,
 * so nothing could ever find them again. Hiding a kept-alive tab runs the same
 * effect cleanup, so the cleanup tells the two apart by the composer's own DOM:
 * a hidden tab's stays in the document, an unmounted one's is gone by the time
 * passive cleanups run. `hostRef` is any element the composer always renders.
 */
export function useReleaseComposerAttachments(key: string, hostRef: RefObject<Element | null>): void {
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !key.startsWith(EPHEMERAL_COMPOSER_KEY_PREFIX)) return;
    return () => {
      if (host.isConnected) return;
      abandonPromptAttachmentUploads(key);
      useComposerAttachmentDraftsStore.getState().dropEntry(key);
    };
  }, [key, hostRef]);
}

/**
 * The composer's attachment drafts, kept in the attachment drafts store under
 * `key` (from useComposerAttachmentKey) so they outlive the composer (see that
 * store). Appends are atomic and signal the limit once per clamped batch, after
 * commit.
 */
export function usePromptAttachments(maxAttachments: number, onLimit: () => void, key: string): PromptAttachments {
  const keyRef = useRef(key);
  keyRef.current = key;
  const drafts = useComposerAttachmentDraftsStore(
    (state) => state.entries[key]?.drafts ?? EMPTY_COMPOSER_ATTACHMENTS.drafts,
  );
  const [limitVersion, setLimitVersion] = useState(0);
  const notifiedLimitVersionRef = useRef(0);

  useEffect(() => {
    if (limitVersion === notifiedLimitVersionRef.current) return;
    notifiedLimitVersionRef.current = limitVersion;
    onLimit();
  }, [onLimit, limitVersion]);

  const appendPromptAttachments = useCallback(
    (incoming: PromptAttachmentDraft[]): PromptAttachmentDraft[] => {
      if (incoming.length === 0) return [];
      const store = useComposerAttachmentDraftsStore.getState();
      const current = store.entries[keyRef.current]?.drafts ?? EMPTY_COMPOSER_ATTACHMENTS.drafts;
      const { accepted, clamped } = clampIncomingFiles(current.length, incoming, maxAttachments);
      // A refused draft never enters the store, so nothing else will free its preview.
      const acceptedIds = new Set(accepted.map((draft) => draft.id));
      for (const draft of incoming) {
        if (!acceptedIds.has(draft.id) && draft.previewUrl) URL.revokeObjectURL(draft.previewUrl);
      }
      if (accepted.length > 0) {
        const byId = new Map(current.map((draft) => [draft.id, draft]));
        for (const draft of accepted) byId.set(draft.id, draft);
        store.setDrafts(keyRef.current, [...byId.values()]);
      }
      if (clamped) {
        setLimitVersion((version) => version + 1);
        const refused = incoming.flatMap((draft) => (!acceptedIds.has(draft.id) && draft.file ? [draft.file] : []));
        reportUploadFailure({
          stage: "client_check",
          reason: "too_many_files",
          refused: true,
          files: refused,
          taskId: taskIdFromComposerAttachmentKey(keyRef.current),
        });
      }
      return accepted;
    },
    [maxAttachments],
  );

  const setPromptAttachments = useCallback<Dispatch<SetStateAction<PromptAttachmentDraft[]>>>((update) => {
    const store = useComposerAttachmentDraftsStore.getState();
    const current = store.entries[keyRef.current]?.drafts ?? EMPTY_COMPOSER_ATTACHMENTS.drafts;
    const next = typeof update === "function" ? update([...current]) : update;
    // One draft per id, the later one winning, as the composer has always kept them.
    store.setDrafts(keyRef.current, [...new Map(next.map((draft) => [draft.id, draft])).values()]);
  }, []);

  const promptAttachments = useMemo(() => [...drafts], [drafts]);
  const promptAttachmentById = useMemo(() => Object.fromEntries(drafts.map((draft) => [draft.id, draft])), [drafts]);

  return { promptAttachments, promptAttachmentById, appendPromptAttachments, setPromptAttachments };
}
