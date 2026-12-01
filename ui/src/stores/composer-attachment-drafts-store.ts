import { create } from "zustand";
// Relative imports only: `bun test` does not resolve the `@/` alias reliably for
// zustand stores and their static imports (AGENTS.md § Conditional gotchas).
import type { PromptAttachment } from "../api/agent-session";
import type { PromptAttachmentDraft } from "../components/prompt/ImageAttachmentControl";
import type { PromptDocumentAtom } from "../components/prompt/prompt-document";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * The files attached in a chat composer that has not sent them yet, per chat.
 *
 * They live here rather than in the composer, so a chat's attachments outlast
 * the composer showing them: switching chats or tabs, a tab page that unmounts,
 * or a composer kept alive while hidden all find them again, already uploaded.
 * Uploads report into this store by key, so one that finishes while its
 * composer is gone still lands. Sending retires the entry, the way it retires
 * the chat's text draft.
 *
 * Kept in memory only: a draft holds the local `File` and its blob preview,
 * neither of which survives a reload. Logout clears it with every other
 * authenticated store.
 */

/** A finished upload, valid for exactly the file (and mask) it was made from. */
export interface StoredPromptUpload {
  projectId: string;
  file: File;
  maskFile: File | null;
  attachment: PromptAttachment;
}

export interface ComposerAttachmentEntry {
  drafts: readonly PromptAttachmentDraft[];
  /** Where each draft sits in the composer's text; the text itself is the chat's text draft. */
  atoms: readonly PromptDocumentAtom[];
  uploads: Readonly<Record<string, StoredPromptUpload>>;
  /** Write order, so the oldest composer-instance entries can be dropped. */
  touched: number;
}

export const EMPTY_COMPOSER_ATTACHMENTS: ComposerAttachmentEntry = Object.freeze({
  drafts: Object.freeze([]) as readonly PromptAttachmentDraft[],
  atoms: Object.freeze([]) as readonly PromptDocumentAtom[],
  uploads: Object.freeze({}),
  touched: 0,
});

/**
 * Keys of composers that belong to no chat. Such a key dies with its composer,
 * which drops the entry when it is really gone (not merely hidden); one gone
 * while hidden cannot tell, so only the newest few are kept as well.
 */
export const EPHEMERAL_COMPOSER_KEY_PREFIX = "composer:";
export const MAX_EPHEMERAL_COMPOSER_ENTRIES = 8;

const TASK_KEY_PREFIX = "task:";

/** The key a chat's attachments are filed under. */
export function composerAttachmentKey(taskId: string): string {
  return `${TASK_KEY_PREFIX}${taskId}`;
}

/** The chat a key belongs to, or null for a composer that has no chat yet. */
export function taskIdFromComposerAttachmentKey(key: string): string | null {
  return key.startsWith(TASK_KEY_PREFIX) ? key.slice(TASK_KEY_PREFIX.length) || null : null;
}

interface ComposerAttachmentDraftsState {
  entries: Record<string, ComposerAttachmentEntry>;
  /** Replaces a composer's drafts. An empty list with no atoms retires the entry. */
  setDrafts: (key: string, drafts: readonly PromptAttachmentDraft[]) => void;
  setAtoms: (key: string, atoms: readonly PromptDocumentAtom[]) => void;
  /** Files a finished upload, unless its draft was removed or replaced meanwhile. */
  recordUpload: (key: string, draftId: string, upload: StoredPromptUpload) => void;
  /** Files a composer's attachments under the chat it now belongs to. */
  moveEntry: (from: string, to: string) => void;
  /** Retires a composer's entry outright, its previews freed: the composer is gone for good. */
  dropEntry: (key: string) => void;
}

let writeCount = 0;

function previewUrls(entries: Record<string, ComposerAttachmentEntry>): Set<string> {
  const urls = new Set<string>();
  for (const entry of Object.values(entries)) {
    for (const item of entry.drafts) if (item.previewUrl) urls.add(item.previewUrl);
  }
  return urls;
}

/** Revokes the previews the store held before and no entry holds now. */
function revokeDropped(
  before: Record<string, ComposerAttachmentEntry>,
  after: Record<string, ComposerAttachmentEntry>,
): void {
  const live = previewUrls(after);
  for (const url of previewUrls(before)) if (!live.has(url)) URL.revokeObjectURL(url);
}

/** Drops the oldest composer-instance entries beyond the cap. */
function capEphemeral(entries: Record<string, ComposerAttachmentEntry>): Record<string, ComposerAttachmentEntry> {
  const ephemeral = Object.entries(entries)
    .filter(([key]) => key.startsWith(EPHEMERAL_COMPOSER_KEY_PREFIX))
    .sort(([, left], [, right]) => right.touched - left.touched);
  if (ephemeral.length <= MAX_EPHEMERAL_COMPOSER_ENTRIES) return entries;
  const next = { ...entries };
  for (const [key] of ephemeral.slice(MAX_EPHEMERAL_COMPOSER_ENTRIES)) delete next[key];
  return next;
}

function withEntry(
  entries: Record<string, ComposerAttachmentEntry>,
  key: string,
  entry: Omit<ComposerAttachmentEntry, "touched">,
): Record<string, ComposerAttachmentEntry> {
  if (entry.drafts.length === 0 && entry.atoms.length === 0) {
    const { [key]: _retired, ...rest } = entries;
    return rest;
  }
  writeCount += 1;
  return capEphemeral({ ...entries, [key]: { ...entry, touched: writeCount } });
}

export const useComposerAttachmentDraftsStore = create<ComposerAttachmentDraftsState>()((set, get) => {
  const commit = (entries: Record<string, ComposerAttachmentEntry>) => {
    const before = get().entries;
    if (entries === before) return;
    set({ entries });
    revokeDropped(before, entries);
  };
  return {
    entries: {},
    setDrafts: (key, drafts) => {
      const current = get().entries[key] ?? EMPTY_COMPOSER_ATTACHMENTS;
      if (current.drafts === drafts) return;
      const byId = new Map(drafts.map((item) => [item.id, item]));
      // An upload stays valid only for the very file and mask it was made from.
      const uploads = Object.fromEntries(
        Object.entries(current.uploads).filter(([id, upload]) => {
          const item = byId.get(id);
          return item?.file === upload.file && (item.maskFile ?? null) === upload.maskFile;
        }),
      );
      commit(withEntry(get().entries, key, { drafts, atoms: current.atoms, uploads }));
    },
    setAtoms: (key, atoms) => {
      const current = get().entries[key];
      if (!current && atoms.length === 0) return;
      if (current?.atoms === atoms) return;
      commit(
        withEntry(get().entries, key, {
          drafts: current?.drafts ?? [],
          atoms,
          uploads: current?.uploads ?? {},
        }),
      );
    },
    recordUpload: (key, draftId, upload) => {
      const current = get().entries[key];
      const item = current?.drafts.find((candidate) => candidate.id === draftId);
      if (!current || !item || item.file !== upload.file || (item.maskFile ?? null) !== upload.maskFile) return;
      commit(withEntry(get().entries, key, { ...current, uploads: { ...current.uploads, [draftId]: upload } }));
    },
    moveEntry: (from, to) => {
      const current = get().entries[from];
      if (!current || from === to) return;
      const { [from]: _moved, ...rest } = get().entries;
      commit(withEntry(rest, to, current));
    },
    dropEntry: (key) => {
      if (!get().entries[key]) return;
      const { [key]: _dropped, ...rest } = get().entries;
      commit(rest);
    },
  };
});

registerAuthenticatedStateReset("composer-attachment-drafts-store", () => {
  const before = useComposerAttachmentDraftsStore.getState().entries;
  useComposerAttachmentDraftsStore.setState({ entries: {} });
  revokeDropped(before, {});
});
