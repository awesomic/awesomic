import { create } from "zustand";
// Relative imports only: `bun test` does not resolve the `@/` alias reliably for
// zustand stores and their static imports (AGENTS.md § Conditional gotchas).
import type { GalleryItem } from "../api/gallery";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * The unsent "Submit a project" form. Desktop tabs are routes, so switching to
 * another tab unmounts the page; holding the draft here lets the author come
 * back to it. It stays in memory on purpose: picked cover files are `File`
 * objects that storage cannot carry, and a reload starting fresh is acceptable.
 */
export interface NewSubmissionDraft {
  link: string;
  title: string;
  description: string;
  category: string;
  tags: string;
  models: string[];
  /** The author picked these themselves, so link detection must not replace them. */
  modelsChosen: boolean;
  categoryChosen: boolean;
  categoryBeforeHint: string | null;
  coverFile: File | null;
  motionFile: File | null;
  /** A case already created by a submit whose cover upload then failed; a retry updates it. */
  created: GalleryItem | null;
}

interface SubmissionDraftState {
  draft: NewSubmissionDraft | null;
  save: (draft: NewSubmissionDraft) => void;
  clear: () => void;
}

export const useSubmissionDraftStore = create<SubmissionDraftState>()((set) => ({
  draft: null,
  save: (draft) => set({ draft }),
  clear: () => set({ draft: null }),
}));

registerAuthenticatedStateReset("submission-draft-store", () => {
  useSubmissionDraftStore.setState({ draft: null });
});
