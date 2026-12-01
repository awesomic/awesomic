import { useEffect, useRef } from "react";
import { toast } from "sonner";
import {
  isCwdFileAuthorizationFailure,
  isCwdFileChangedConflict,
  isCwdFileEditInProgress,
  isCwdFileMissing,
  isWorkspaceOnlyWrite,
  readFile,
  writeFile,
} from "@/api/cwd-files";
import type { ImageEdit, SkippedImageEdit, SkippedTextEdit, StyleEdit, TextEdit } from "@/lib/preview-edit-patch";
import { applyAllEditsToSourceWithReport } from "@/lib/preview-edit-patch";
import { type PreviewEditSet, rebaseEditsOntoChangedSource } from "@/lib/preview-edit-rebase";
import { buildAgentTextEditRequest, meaningfulTextChanges } from "@/lib/preview-edit-text-field";
import { sha256Bytes } from "@/lib/upload-file";
import { useComposerPrefillStore } from "@/stores/composer-prefill-store";
import { useEditStore } from "@/stores/edit-store";
import { usePreviewStore } from "@/stores/preview-store";
import { useRenderedPreviewSourceStore } from "@/stores/rendered-preview-source-store";

/** One edit session's changes for one file, captured while edit mode is on. */
interface PendingWrite {
  sessionId: string;
  taskId: string;
  path: string;
  /**
   * The document the user edited and its source — the bytes the preview
   * showed, not a separate read that may already hold someone else's newer
   * save. Null when its source was unknown, which leaves nothing safe to save.
   */
  base: EditedDocument | null;
  edits: StyleEdit[];
  textEdits: TextEdit[];
  imageEdits: ImageEdit[];
  /**
   * Every page this session's save sent, with what it would report. A save
   * whose answer was lost may have landed, rebased onto someone else's change:
   * a Retry that reads one of these back finds its own save, not a competing one.
   */
  sent: Map<string, SaveOutcome>;
}

/** What one save wrote, for the report after it. */
interface SaveOutcome {
  set: PreviewEditSet;
  /** Edits dropped because the page changed under them during the session. */
  changedSkipped: number;
  skippedText: SkippedTextEdit[];
  /** Image swaps the patch couldn't anchor in the page as written, so they weren't saved. */
  skippedImages: SkippedImageEdit[];
  /** The page took the save, but Files kept the different version it already had. */
  notInFiles: boolean;
}

/** One preview document (`data-preview-document`) and the source it was prepared from. */
interface EditedDocument {
  nonce: string;
  source: string;
}

/**
 * How many times a save re-reads the page after someone else saved it between
 * this save's read and its write. Each attempt re-reads and rebases, so only a
 * page that keeps changing every few hundred milliseconds runs out; then the
 * user gets Retry, never an overwrite.
 */
const MAX_SAVE_ATTEMPTS = 3;

/**
 * Read the page, carry the edits over if it changed during the session, and
 * write it back only if it is still exactly what was read — the server refuses
 * the write otherwise, so a save that lands between our read and our write is
 * never overwritten.
 */
async function saveEditsOnce(pending: PendingWrite, base: string): Promise<SaveOutcome> {
  const bytes = new Uint8Array(await (await readFile(pending.sessionId, pending.path)).blob.arrayBuffer());
  const current = new TextDecoder().decode(bytes);
  let source = base;
  let set: PreviewEditSet = pending;
  let changedSkipped = 0;
  // A save whose answer was lost (a dropped connection, a partial commit) may
  // have landed: then the page holds exactly what it sent, and nothing of the
  // user's was lost. Whether Files took it is unknown, so the same bytes go
  // again: the server takes an identical save without a new version, and its
  // answer says whether Files holds them, so the report is true.
  const landed = pending.sent.get(current);
  if (landed) {
    const written = await writeFile(pending.sessionId, pending.path, current, { ifMatch: await sha256Bytes(bytes) });
    return { ...landed, notInFiles: isWorkspaceOnlyWrite(written) };
  }
  if (current !== base) {
    const rebased = rebaseEditsOntoChangedSource(base, current, pending);
    source = current;
    set = rebased;
    changedSkipped = rebased.skipped;
  }
  // One anchor pass per kind yields both the patched document and the skip
  // lists, so the report matches exactly what was written.
  const { html, skippedText, skippedImages } = applyAllEditsToSourceWithReport(
    source,
    set.edits,
    set.textEdits,
    set.imageEdits,
  );
  const outcome: SaveOutcome = { set, changedSkipped, skippedText, skippedImages, notInFiles: false };
  if (html === current) return outcome;
  pending.sent.set(html, outcome);
  const written = await writeFile(pending.sessionId, pending.path, html, { ifMatch: await sha256Bytes(bytes) });
  return { ...outcome, notInFiles: isWorkspaceOnlyWrite(written) };
}

/**
 * What a failed save tells the user, and whether Retry can help: a save the
 * user may no longer make, or of a page that is gone, never succeeds on Retry.
 */
function saveFailureNotice(error: unknown): { message: string; retry: boolean } {
  if (isCwdFileAuthorizationFailure(error)) {
    return { message: "You can't edit this page anymore, so your changes weren't saved.", retry: false };
  }
  if (isCwdFileMissing(error)) {
    return { message: "This page was moved or deleted, so your changes weren't saved.", retry: false };
  }
  if (isCwdFileEditInProgress(error)) {
    return {
      message: "The agent is still working in this project. Retry when it's done to save your changes.",
      retry: true,
    };
  }
  if (isCwdFileChangedConflict(error)) {
    return { message: "This page keeps changing, so your changes weren't saved yet.", retry: true };
  }
  return { message: "Couldn't save your changes.", retry: true };
}

/** The page whose edits are being collected right now. */
interface BoundPage {
  taskId: string;
  path: string;
}

/**
 * Persists visual-editor edits back into the artifact's source HTML (§52 PR-3).
 *
 * A whole edit session is ONE version: edits accumulate in `edit-store` and are
 * shown live in the iframe via postMessage (refreshKey is frozen, so no reload),
 * but the source file is written exactly ONCE per page — when the session for
 * that page ends — instead of on every change. The pending payload is the
 * session's edits plus the source of the preview document the user edited,
 * taken at the first edit, captured while edit mode is on (the store clears
 * its edits on exit).
 *
 * A session for a page ends on an explicit exit, on teardown (unmount or a task
 * switch), or when the user moves to another page while editing: the edits made
 * so far are saved to the page they were made on, and editing continues on the
 * new page (`activePath`). Slide decks keep edit mode while paging.
 *
 * At save time the file is read again. If someone else (usually the agent)
 * changed it during the session, only the edits whose element is provably the
 * same element are re-applied to the new file and the user is told how many
 * didn't make it — the agent's changes are never overwritten. The write is
 * conditional on the bytes just read; when another save lands in between, the
 * save reads and rebases again.
 */
export function usePreviewEditPersistence(
  sessionId: string | null,
  activePath: string | null,
  activePathIsHtml: boolean,
  ownerId: string,
): void {
  // Edit state is global, but the same chat can be on screen in two panes (a
  // chat tab beside its preview tab), each running this hook. Only the pane
  // whose Edit toggle started the session saves it and follows its page;
  // the others stay idle, so a session is written once and never pulled
  // between two pages. When the owning pane goes away it ends the session
  // (see the teardown below), so editing never continues unsaved.
  const editModeTaskId = useEditStore((s) => (s.editOwnerId === ownerId ? s.editModeTaskId : null));
  const editedPath = useEditStore((s) => (s.editOwnerId === ownerId ? s.editedPath : null));
  const edits = useEditStore((s) => s.edits);
  const textEdits = useEditStore((s) => s.textEdits);
  const imageEdits = useEditStore((s) => s.imageEdits);
  const editDocumentNonce = useEditStore((s) => s.editDocumentNonce);
  const markPersisted = useEditStore((s) => s.markPersisted);
  const setEditMode = useEditStore((s) => s.setEditMode);

  const baseRef = useRef<EditedDocument | null>(null);
  // Every preview document the session's live edits reached: the first one
  // (the base) and each fresh one a reload (a Desktop/Tablet switch) got them replayed into.
  const sessionDocumentsRef = useRef(new Set<string>());
  const pendingRef = useRef<PendingWrite | null>(null);
  const everEditedRef = useRef(false);
  const boundRef = useRef<BoundPage | null>(null);
  const lastWriteRef = useRef<Promise<unknown>>(Promise.resolve());

  // Save one page's session: re-read the file, carry the edits over if it
  // changed meanwhile, write once, and say plainly what couldn't be saved. A
  // failed write keeps the payload behind a Retry action instead of dropping it.
  const persistRef = useRef<(pending: PendingWrite) => Promise<void>>(async () => {});
  persistRef.current = async (pending) => {
    // Every exit ends this save before the preview reloads, so the reload
    // brings the saved page and frames that showed the old one stay unknown.
    const endSave = () => useRenderedPreviewSourceStore.getState().endSave(pending.path);
    if (pending.base === null) {
      // Without the document the user edited, a save can't tell the user's
      // changes from anyone else's, and a read now is no substitute: it may
      // already hold a newer save these edits would overwrite. So say so
      // instead of saving blind; there is nothing safe to retry. The frames the
      // session reached were forgotten on flush and still show its live edits:
      // reload them so the page is editable again.
      console.warn("No preview document for the visual-editor changes", pending.path);
      endSave();
      usePreviewStore.getState().triggerRefresh();
      toast.error("Couldn't load this page, so your changes weren't saved. Open Edit and make them again.", {
        duration: Number.POSITIVE_INFINITY,
      });
      return;
    }
    const base = pending.base.source;
    let outcome: SaveOutcome | null = null;
    try {
      for (let attempt = 1; outcome === null; attempt++) {
        try {
          outcome = await saveEditsOnce(pending, base);
        } catch (err) {
          if (!isCwdFileChangedConflict(err) || attempt >= MAX_SAVE_ATTEMPTS) throw err;
        }
      }
    } catch (err) {
      console.warn("Failed to persist visual-editor changes", err);
      // The frame still shows the unsaved edits over a document the session
      // forgot; reloading it shows the page as saved and makes it editable again.
      endSave();
      usePreviewStore.getState().triggerRefresh();
      const notice = saveFailureNotice(err);
      toast.error(notice.message, {
        duration: Number.POSITIVE_INFINITY,
        ...(notice.retry && { action: { label: "Retry", onClick: () => enqueueRef.current(pending) } }),
      });
      return;
    }
    const { set, changedSkipped, skippedText, skippedImages, notInFiles } = outcome;
    endSave();
    markPersisted();

    if (notInFiles) {
      toast.warning(
        "Your changes are saved on the page, but Files has a different version of it, so Files keeps that one.",
        { duration: 10000 },
      );
    }

    if (changedSkipped > 0) {
      toast.warning(
        changedSkipped === 1
          ? "This page changed while you were editing, so 1 of your changes wasn't saved."
          : `This page changed while you were editing, so ${changedSkipped} of your changes weren't saved.`,
        { duration: 10000 },
      );
    }
    // An image swap whose element the page no longer pins down (its original
    // picture now appears twice, or the element is gone) was not written: say
    // so, never let it vanish on reload.
    if (skippedImages.length > 0) {
      toast.warning(
        skippedImages.length === 1
          ? "1 image replacement couldn't be saved on this page. Ask the agent in the chat to replace it."
          : `${skippedImages.length} image replacements couldn't be saved on this page. Ask the agent in the chat to replace them.`,
        { duration: 10000 },
      );
    }
    // B2/§71: text the engine couldn't persist (built by the page's JS, or
    // otherwise not anchorable) is signalled here — never a silent revert. The
    // count and the "Ask the agent" message come from the same set, so the
    // action is always present when we warn.
    const skippedChanges = skippedText
      .map((s) => set.textEdits.find((t) => t.selector === s.selector))
      .filter((t): t is TextEdit => t !== undefined);
    const changes = meaningfulTextChanges(skippedChanges);
    const message = buildAgentTextEditRequest(changes);
    if (changes.length > 0 && message) {
      toast.warning(
        changes.length === 1
          ? "This text can't be edited here. Ask the agent in the chat to change it."
          : `${changes.length} edits couldn't be saved here. Ask the agent in the chat to change them.`,
        {
          duration: 10000,
          action: {
            label: "Ask the agent",
            onClick: () => useComposerPrefillStore.getState().requestPrefill(pending.taskId, message),
          },
        },
      );
    }
  };

  // Saves run one after another: the next page's base read, a quick return to
  // a page just saved, and a late Retry each wait for the saves before them, so
  // none reads a copy an earlier save hasn't landed in yet.
  const enqueueRef = useRef<(pending: PendingWrite) => void>(() => {});
  enqueueRef.current = (pending) => {
    // Until this save is done, a frame that loads the page may show the copy
    // from before it: such frames stay unknown, so no session starts on them.
    useRenderedPreviewSourceStore.getState().beginSave(pending.path);
    // Runs after the save before it however that one ended, so a throw in one
    // save's report never skips a later save and leaves its page unknown.
    const run = () => persistRef.current(pending);
    lastWriteRef.current = lastWriteRef.current.then(run, run);
  };

  // Save whatever's pending, exactly once (clears pendingRef so repeated calls
  // from exit + teardown don't double-write). Kept in a ref so the unmount /
  // session-change cleanup always calls the latest closure.
  const flushRef = useRef<() => void>(() => {});
  flushRef.current = () => {
    const pending = pendingRef.current;
    if (!pending) return;
    pendingRef.current = null;
    // Every frame the session's live edits reached keeps them until it
    // reloads, so its document no longer matches its source: forget each one
    // until then, not just the base the save is made against.
    const sources = useRenderedPreviewSourceStore.getState();
    if (pending.base) sources.forget(pending.base.nonce);
    for (const nonce of sessionDocumentsRef.current) sources.forget(nonce);
    sessionDocumentsRef.current = new Set();
    enqueueRef.current(pending);
  };

  // A session for a page ends when edit mode turns off or moves to another page:
  // save that page, then forget its base synchronously, so nothing computed in
  // this same commit can pair the next page with this page's content. Declared
  // before the base-fetch and payload effects so it runs first in the commit.
  useEffect(() => {
    const previous = boundRef.current;
    const next = editModeTaskId && editedPath ? { taskId: editModeTaskId, path: editedPath } : null;
    if (previous && (!next || next.taskId !== previous.taskId || next.path !== previous.path)) {
      flushRef.current();
      baseRef.current = null;
      everEditedRef.current = false;
      sessionDocumentsRef.current = new Set();
    }
    boundRef.current = next;
  }, [editModeTaskId, editedPath]);

  // Editing follows the page on screen. Moving to another HTML page (page
  // arrows, a slide in the filmstrip, the file tree) re-binds the session to it;
  // moving to a file the editor can't edit ends the session. Either way the
  // effect above has already saved the previous page. A transient null path
  // (the preview between two files) is not a move.
  useEffect(() => {
    if (!editModeTaskId || !activePath || !editedPath || activePath === editedPath) return;
    if (activePathIsHtml) setEditMode(true, editModeTaskId, activePath, ownerId);
    else setEditMode(false);
  }, [activePath, activePathIsHtml, editModeTaskId, editedPath, ownerId, setEditMode]);

  // Leaving edit mode forgets the session's document; the next one is taken at its first edit.
  useEffect(() => {
    if (sessionId && editModeTaskId && editedPath) return;
    baseRef.current = null;
    everEditedRef.current = false;
    sessionDocumentsRef.current = new Set();
  }, [sessionId, editModeTaskId, editedPath]);

  // Once the session has edits, each document the overlay attaches to shows
  // them (the overlay replays them into a fresh one).
  useEffect(() => {
    if (sessionId && editModeTaskId && editedPath && editDocumentNonce !== null && everEditedRef.current) {
      sessionDocumentsRef.current.add(editDocumentNonce);
    }
  }, [sessionId, editModeTaskId, editedPath, editDocumentNonce]);

  // While active, keep the pending payload current — no write per change. Skips
  // the no-op initial render (no edits yet), but once anything has been edited it
  // keeps capturing — so undoing back to empty still saves the undo.
  useEffect(() => {
    if (!sessionId || !editModeTaskId || !editedPath) return;
    // A teardown earlier in this commit (a session change) may have saved and
    // ended the session these values describe: never capture it a second time.
    const live = useEditStore.getState();
    if (live.editOwnerId !== ownerId || live.editModeTaskId !== editModeTaskId || live.editedPath !== editedPath)
      return;
    if (edits.length > 0 || textEdits.length > 0 || imageEdits.length > 0) everEditedRef.current = true;
    if (!everEditedRef.current) return;
    const shownNow = useEditStore.getState().editDocumentNonce;
    if (shownNow !== null) sessionDocumentsRef.current.add(shownNow);
    // The session's base is the document the overlay is attached to, taken at
    // the first edit: picking waits until that document's source is known, and
    // the preview doesn't reload while its page is being edited.
    if (baseRef.current === null) {
      const nonce = useEditStore.getState().editDocumentNonce;
      const source = nonce === null ? undefined : useRenderedPreviewSourceStore.getState().sources[nonce];
      if (nonce !== null && source !== undefined) baseRef.current = { nonce, source };
    }
    pendingRef.current = {
      sessionId,
      taskId: editModeTaskId,
      path: editedPath,
      base: baseRef.current,
      edits,
      textEdits,
      imageEdits,
      sent: new Map(),
    };
  }, [sessionId, editModeTaskId, editedPath, edits, textEdits, imageEdits, ownerId]);

  // Teardown — unmount, a hidden tab, or a session change (task switch) — ends
  // this pane's part in the session without an explicit toggle-off: save what's
  // pending, and if this pane owns the session, end it. Nobody else would save
  // it, so leaving it on would let the user keep editing into the void.
  // biome-ignore lint/correctness/useExhaustiveDependencies: cleanup runs on sessionId change / unmount; flushRef is a stable ref
  useEffect(
    () => () => {
      flushRef.current();
      const store = useEditStore.getState();
      if (store.editOwnerId === ownerId) store.setEditMode(false);
    },
    [sessionId, ownerId],
  );
}
