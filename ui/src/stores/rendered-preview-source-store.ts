import { create } from "zustand";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * The HTML source behind each prepared preview document, keyed by the
 * document's nonce (the iframe's `data-preview-document`). The visual editor
 * saves against exactly the source of the document the user edited — not a
 * separate read of the file, which may already hold someone else's newer save,
 * and not another pane's copy of the same page.
 *
 * `HtmlPreview` holds a document's source for as long as its frame shows it and
 * releases it when the frame stops (a new document, a hidden tab, unmount), so
 * every frame on screen keeps its own source however many others load. Once an
 * edit session on a document ends, its frame keeps that session's live edits
 * until it reloads, so the document no longer matches its source: the session
 * forgets it, and it stays unknown — even when its frame is shown again — until
 * the reload brings a new document.
 *
 * A frame of a page whose edits are still being saved may show the copy from
 * before that save, which a new session must never take as its base: when a
 * save is queued every frame of the page is forgotten, frames loaded while it
 * is queued or in flight stay unknown, and when it is done those are forgotten
 * too, so each reloads into the saved page before it can be edited.
 */
interface RenderedPreviewSourceState {
  sources: Record<string, string>;
  /** Documents whose edit session ended; their frames show its live edits until they reload. */
  ended: Record<string, true>;
  /**
   * The page each held document shows, so a save can forget them all. Keyed by
   * path alone: every chat of a project shares its file tree, so a save in one
   * chat makes another chat's frame of that path stale too. The same path in
   * another project only costs that frame a reload.
   */
  pages: Record<string, string>;
  /** Pages with a visual-editor save queued or in flight, and how many. */
  saving: Record<string, number>;
  hold: (documentNonce: string, source: string, path: string) => void;
  release: (documentNonce: string) => void;
  forget: (documentNonce: string) => void;
  /** A save of `page` was queued: forget every document of it. */
  beginSave: (page: string) => void;
  /** A save of `page` is done (saved or not): forget every document of it. */
  endSave: (page: string) => void;
}

const withoutKey = <T>(record: Record<string, T>, key: string): Record<string, T> => {
  const { [key]: _removed, ...rest } = record;
  return rest;
};

/** Every document of `page`, shown or hidden, becomes unknown until its frame reloads. */
function forgetPage(
  state: RenderedPreviewSourceState,
  page: string,
): Pick<RenderedPreviewSourceState, "sources" | "pages" | "ended"> {
  const sources = { ...state.sources };
  const pages = { ...state.pages };
  const ended = { ...state.ended };
  for (const nonce of Object.keys(state.pages)) {
    if (state.pages[nonce] !== page) continue;
    delete sources[nonce];
    delete pages[nonce];
    ended[nonce] = true;
  }
  return { sources, pages, ended };
}

export const useRenderedPreviewSourceStore = create<RenderedPreviewSourceState>()((set) => ({
  sources: {},
  ended: {},
  pages: {},
  saving: {},
  hold: (documentNonce, source, page) =>
    set((state) => {
      if (state.ended[documentNonce]) return state;
      if (state.saving[page]) return { ended: { ...state.ended, [documentNonce]: true } };
      if (state.sources[documentNonce] === source && state.pages[documentNonce] === page) return state;
      return {
        sources: { ...state.sources, [documentNonce]: source },
        pages: { ...state.pages, [documentNonce]: page },
      };
    }),
  release: (documentNonce) =>
    set((state) => (documentNonce in state.sources ? { sources: withoutKey(state.sources, documentNonce) } : state)),
  forget: (documentNonce) =>
    set((state) => ({
      sources: withoutKey(state.sources, documentNonce),
      ended: { ...state.ended, [documentNonce]: true },
    })),
  beginSave: (page) =>
    set((state) => ({
      ...forgetPage(state, page),
      saving: { ...state.saving, [page]: (state.saving[page] ?? 0) + 1 },
    })),
  endSave: (page) =>
    set((state) => {
      const left = (state.saving[page] ?? 0) - 1;
      return {
        ...forgetPage(state, page),
        saving: left > 0 ? { ...state.saving, [page]: left } : withoutKey(state.saving, page),
      };
    }),
}));

registerAuthenticatedStateReset("rendered-preview-source-store", () => {
  useRenderedPreviewSourceStore.setState({ sources: {}, ended: {}, pages: {}, saving: {} });
});
