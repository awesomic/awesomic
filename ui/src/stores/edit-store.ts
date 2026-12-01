import { create } from "zustand";
import type { ImageEdit, StyleEdit, TextEdit } from "@/lib/preview-edit-patch";
import type { PreviewEditViewport } from "@/lib/preview-edit-protocol";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Visual-editor mode state (§52 PR-2). Mirrors `comment-store`: a single
 * `editModeTaskId` gates the left-panel swap + preview overlay, so edit-mode and
 * comment-mode are kept mutually exclusive at the call site (both replace the
 * chat column). The selected element + accumulated edits + undo/redo history live
 * here so every later panel (PR-3 typography, PR-4 appearance) gets undo for free.
 *
 * PR-2 only reads (selection → read-only capability panel); `setEdit` is the
 * producer seam the PR-3/4 controls call, and the live-apply + source persist
 * land alongside those controls.
 */

/** The element the user picked in the preview, resolved by the iframe runtime. */
export interface EditSelection {
  selector: string;
  tag: string;
  text: string;
  /** Resolved values for `PREVIEW_EDIT_QUERY_PROPERTIES`. */
  computed: Record<string, string>;
  inlineCss: string;
  /** Single direct text-node value, or null when the element isn't safely
      text-editable (mixes text with markup). Drives the text-content control
      and anchors text edits, so once the element has a text edit it stays the
      page's original text (`textOriginals`), never the live edited text the
      page reports when the element is read again. */
  editableText: string | null;
  /** Current (inlined) `src` when the element is an `<img>`, else null. Drives
      the image-swap control + seeds the live-restore baseline for undo. */
  imageSrc: string | null;
}

/** One undo/redo checkpoint — all edit kinds move together so undo is coherent. */
interface EditSnapshot {
  edits: StyleEdit[];
  textEdits: TextEdit[];
  imageEdits: ImageEdit[];
}

interface EditState {
  /** Task whose preview is in edit-mode; null = off (mirrors commentModeTaskId). */
  editModeTaskId: string | null;
  /** Artifact file path being edited — drives echo-suppression in HtmlPreview. */
  editedPath: string | null;
  /**
   * The page instance that started this session and alone saves it. The same
   * chat can be mounted in two panes at once; without a single owner both
   * would write the session.
   */
  editOwnerId: string | null;
  /**
   * Which edit session is live: moves on every `setEditMode` (entering, leaving,
   * or moving to another page) and on sign-out. Work that finishes after an
   * `await` (an image upload) carries the value it started under, so it can
   * never land in a later session — on another page — that took its place.
   */
  editSession: number;
  /** Currently selected element (null until the user clicks one). */
  selection: EditSelection | null;
  /** Accumulated style edits for this session — a source for live-apply + persist. */
  edits: StyleEdit[];
  /** Accumulated text-content edits (keyed by selector). */
  textEdits: TextEdit[];
  /** Accumulated image-swap edits (keyed by selector). */
  imageEdits: ImageEdit[];
  /**
   * Original source text per selector, captured the first time an element's text
   * is edited and never pruned during the session. Undo can drop a `textEdit`,
   * but the live preview still needs the original to restore — so it lives
   * outside the undo snapshots and seeds the `sync` text payload.
   */
  textOriginals: Record<string, string>;
  /** Original (inlined) image src per selector — same role as `textOriginals`
      for the image-swap control, so undo restores the original image live. */
  imageOriginals: Record<string, string>;
  /**
   * Live (browser-resolvable) src per edited selector — a data/blob URL the
   * sandboxed iframe can paint immediately. The persisted `imageEdits` value is
   * the workspace-relative ref instead, which only resolves after the inliner
   * runs on reload; the opaque iframe can't load it live. Session-wide (outside
   * snapshots): undo drops the `imageEdit` so the sync falls back to the
   * original, while redo re-shows this live URL. */
  imageLive: Record<string, string>;
  /** Undo/redo: full snapshots (styles + texts) to either side of the present. */
  past: EditSnapshot[];
  future: EditSnapshot[];
  /**
   * Monotonic count of persisted source writes. A manual edit-mode write hits the
   * cwd PUT endpoint directly — no FS watcher (run-scoped) and no `file_write` SSE
   * fire for it — so the preview refresh key would never move. This counter feeds
   * `HtmlPreview`'s `liveRefreshKey`; frozen during edit-mode (live `sync` shows
   * the edits) it thaws on exit for the one clean reload of the persisted source.
   */
  persistWriteSeq: number;
  /**
   * The saved-CSS scope the edited page renders at, as reported by the page
   * itself (`edit-ready`). Null until the first report of this edit session.
   */
  editScope: PreviewEditViewport | null;
  /**
   * The nonce of the preview document the edit overlay is attached to, as the
   * page reported it (`edit-ready`): the document the user's edits are made on.
   */
  editDocumentNonce: string | null;

  setEditMode: (on: boolean, taskId?: string, path?: string, ownerId?: string) => void;
  /** Bump after each successful source persist — see `persistWriteSeq`. */
  markPersisted: () => void;
  selectElement: (selection: EditSelection | null) => void;
  setEditScope: (scope: PreviewEditViewport) => void;
  setEditDocument: (documentNonce: string) => void;
  setEdit: (edit: StyleEdit) => void;
  /** Upsert several style edits in one undo step (e.g. a gradient that writes
      background-image + clip + text-fill-color together). */
  setEdits: (edits: StyleEdit[]) => void;
  setTextEdit: (edit: TextEdit) => void;
  /**
   * Record an image swap made in `session`. Returns false, changing nothing,
   * when that session has ended — the page it was picked on is no longer the
   * one being edited.
   */
  setImageEdit: (edit: ImageEdit, originalSrc: string, liveSrc: string, session: number) => boolean;
  undo: () => void;
  redo: () => void;
}

/** Cap on retained undo checkpoints — bounds memory over a long edit session. */
const MAX_HISTORY = 100;

/** Capture the present edit state as an undo/redo checkpoint. */
function snapshot(state: { edits: StyleEdit[]; textEdits: TextEdit[]; imageEdits: ImageEdit[] }): EditSnapshot {
  return { edits: state.edits, textEdits: state.textEdits, imageEdits: state.imageEdits };
}

/** Push a checkpoint onto the undo stack, dropping the oldest past MAX_HISTORY. */
function pushPast(past: readonly EditSnapshot[], next: EditSnapshot): EditSnapshot[] {
  const grown = [...past, next];
  return grown.length > MAX_HISTORY ? grown.slice(grown.length - MAX_HISTORY) : grown;
}

/** Identity of a style slot: one declaration per (viewport, selector, property). */
function editKey(edit: StyleEdit): string {
  return `${edit.viewport}|${edit.selector}|${edit.property}`;
}

/** Upsert one style edit — replace the matching slot in place, else append. */
function upsertEdit(edits: readonly StyleEdit[], edit: StyleEdit): StyleEdit[] {
  const key = editKey(edit);
  const idx = edits.findIndex((e) => editKey(e) === key);
  if (idx === -1) return [...edits, edit];
  const next = edits.slice();
  next[idx] = edit;
  return next;
}

/** Upsert one text edit — one slot per selector. */
function upsertTextEdit(edits: readonly TextEdit[], edit: TextEdit): TextEdit[] {
  const idx = edits.findIndex((e) => e.selector === edit.selector);
  if (idx === -1) return [...edits, edit];
  const next = edits.slice();
  next[idx] = edit;
  return next;
}

/** Upsert one image edit — one slot per selector. */
function upsertImageEdit(edits: readonly ImageEdit[], edit: ImageEdit): ImageEdit[] {
  const idx = edits.findIndex((e) => e.selector === edit.selector);
  if (idx === -1) return [...edits, edit];
  const next = edits.slice();
  next[idx] = edit;
  return next;
}

export const useEditStore = create<EditState>()((set, get) => ({
  editModeTaskId: null,
  editedPath: null,
  editOwnerId: null,
  editSession: 0,
  selection: null,
  edits: [],
  textEdits: [],
  imageEdits: [],
  textOriginals: {},
  imageOriginals: {},
  imageLive: {},
  past: [],
  future: [],
  persistWriteSeq: 0,
  editScope: null,
  editDocumentNonce: null,

  // Entering resets the session (selection, edits, history); leaving clears all.
  // Moving to another page keeps the attached document until the overlay reports the next one.
  setEditMode: (on, taskId, path, ownerId) =>
    set((state) => ({
      editModeTaskId: on ? (taskId ?? null) : null,
      editedPath: on ? (path ?? null) : null,
      editOwnerId: on ? (ownerId ?? null) : null,
      editSession: state.editSession + 1,
      selection: null,
      edits: [],
      textEdits: [],
      imageEdits: [],
      textOriginals: {},
      imageOriginals: {},
      imageLive: {},
      past: [],
      future: [],
      editScope: null,
      editDocumentNonce: on ? state.editDocumentNonce : null,
    })),

  markPersisted: () => set((state) => ({ persistWriteSeq: state.persistWriteSeq + 1 })),

  // A re-read (screen-size switch, re-click) reports the live, already edited
  // text; a text edit must stay anchored to the text the saved page holds.
  selectElement: (selection) =>
    set((state) => {
      if (selection === null || !(selection.selector in state.textOriginals)) return { selection };
      return { selection: { ...selection, editableText: state.textOriginals[selection.selector] ?? null } };
    }),

  setEditScope: (editScope) => set({ editScope }),

  setEditDocument: (editDocumentNonce) => set({ editDocumentNonce }),

  setEdit: (edit) =>
    set((state) => ({
      past: pushPast(state.past, snapshot(state)),
      future: [],
      edits: upsertEdit(state.edits, edit),
    })),

  setEdits: (incoming) =>
    set((state) => ({
      past: pushPast(state.past, snapshot(state)),
      future: [],
      edits: incoming.reduce((acc, edit) => upsertEdit(acc, edit), state.edits),
    })),

  setTextEdit: (edit) =>
    set((state) => ({
      past: pushPast(state.past, snapshot(state)),
      future: [],
      textEdits: upsertTextEdit(state.textEdits, edit),
      textOriginals:
        edit.selector in state.textOriginals
          ? state.textOriginals
          : { ...state.textOriginals, [edit.selector]: edit.originalText },
    })),

  setImageEdit: (edit, originalSrc, liveSrc, session) => {
    if (get().editSession !== session) return false;
    set((state) => ({
      past: pushPast(state.past, snapshot(state)),
      future: [],
      imageEdits: upsertImageEdit(state.imageEdits, edit),
      imageOriginals:
        edit.selector in state.imageOriginals
          ? state.imageOriginals
          : { ...state.imageOriginals, [edit.selector]: originalSrc },
      imageLive: { ...state.imageLive, [edit.selector]: liveSrc },
    }));
    return true;
  },

  undo: () =>
    set((state) => {
      if (state.past.length === 0) return {};
      const previous = state.past[state.past.length - 1] as EditSnapshot;
      return {
        past: state.past.slice(0, -1),
        future: [snapshot(state), ...state.future],
        edits: previous.edits,
        textEdits: previous.textEdits,
        imageEdits: previous.imageEdits,
      };
    }),

  redo: () =>
    set((state) => {
      if (state.future.length === 0) return {};
      const next = state.future[0] as EditSnapshot;
      return {
        past: pushPast(state.past, snapshot(state)),
        future: state.future.slice(1),
        edits: next.edits,
        textEdits: next.textEdits,
        imageEdits: next.imageEdits,
      };
    }),
}));

registerAuthenticatedStateReset("edit-store", () => {
  useEditStore.setState((state) => ({
    editModeTaskId: null,
    editedPath: null,
    editOwnerId: null,
    editSession: state.editSession + 1,
    selection: null,
    edits: [],
    textEdits: [],
    imageEdits: [],
    textOriginals: {},
    imageOriginals: {},
    imageLive: {},
    past: [],
    future: [],
    persistWriteSeq: 0,
    editDocumentNonce: null,
    editScope: null,
  }));
});
