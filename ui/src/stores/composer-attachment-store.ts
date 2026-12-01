import * as v from "valibot";
import { create } from "zustand";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

const nullableText = v.optional(v.nullable(v.string()));

/** A queued Explore attachment as it survives a reload in session storage. */
const ComposerExploreAttachmentSchema = v.object({
  kind: v.picklist(["project", "skill", "prompt", "app"]),
  ref: v.pipe(v.string(), v.nonEmpty()),
  title: v.pipe(v.string(), v.nonEmpty()),
  preview: v.object({
    kind: v.picklist(["image", "video", "logo", "none"]),
    url: v.nullable(v.string()),
    poster: v.nullable(v.string()),
  }),
  meta: v.object({
    description: nullableText,
    text: v.optional(
      v.pipe(
        v.nullable(v.string()),
        v.transform((text) => text?.slice(0, 8192) ?? null),
      ),
    ),
    href: nullableText,
    versionId: nullableText,
    connected: v.optional(v.boolean()),
    appKind: v.optional(v.picklist(["mcp", "composio"])),
    installationId: nullableText,
  }),
});

export type ComposerExploreKind = v.InferOutput<typeof ComposerExploreAttachmentSchema>["kind"];
export type ComposerExploreAttachment = v.InferOutput<typeof ComposerExploreAttachmentSchema>;

interface PendingFileComposerAttachment {
  projectId: string;
  fileId: string;
  name: string;
  mimeType: string | null;
  isImage: boolean;
}

interface ComposerAttachmentState {
  pending: Array<PendingFileComposerAttachment & { key: string }>;
  explore: ComposerExploreAttachment[];
  queue: (attachment: PendingFileComposerAttachment | ComposerExploreAttachment) => ComposerAttachmentQueueResult;
  consume: (keys: string[]) => void;
  removeExplore: (kind: ComposerExploreKind, ref: string) => void;
  clearExplore: () => void;
  updateExplore: (kind: ComposerExploreKind, ref: string, update: Partial<ComposerExploreAttachment["meta"]>) => void;
}

export type ComposerAttachmentQueueResult = "added" | "duplicate" | "limit";

const MAX_EXPLORE_CAPABILITIES = 10;
let keySeq = 0;

function isExploreAttachment(
  value: PendingFileComposerAttachment | ComposerExploreAttachment,
): value is ComposerExploreAttachment {
  return "kind" in value;
}

function parseExploreAttachment(value: unknown): ComposerExploreAttachment | null {
  const result = v.safeParse(ComposerExploreAttachmentSchema, value);
  return result.success ? result.output : null;
}

function readExploreAttachments(): ComposerExploreAttachment[] {
  if (typeof sessionStorage === "undefined") return [];
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEYS.pendingExploreAttachments) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value
      .map(parseExploreAttachment)
      .filter((entry): entry is ComposerExploreAttachment => entry !== null)
      .slice(0, MAX_EXPLORE_CAPABILITIES);
  } catch {
    return [];
  }
}

function persistExploreAttachments(entries: readonly ComposerExploreAttachment[]): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    if (entries.length === 0) sessionStorage.removeItem(STORAGE_KEYS.pendingExploreAttachments);
    else sessionStorage.setItem(STORAGE_KEYS.pendingExploreAttachments, JSON.stringify(entries));
  } catch {
    // Storage can be unavailable in private browsing; keep the in-memory chip.
  }
}

export const useComposerAttachmentStore = create<ComposerAttachmentState>()((set, get) => ({
  pending: [],
  explore: readExploreAttachments(),
  queue: (attachment) => {
    if (!isExploreAttachment(attachment)) {
      set((state) => ({ pending: [...state.pending, { ...attachment, key: `cmp-att-${Date.now()}-${keySeq++}` }] }));
      return "added";
    }
    const current = get().explore;
    if (current.some((entry) => entry.kind === attachment.kind && entry.ref === attachment.ref)) return "duplicate";
    const count = current.filter((entry) => entry.kind !== "project").length;
    if (attachment.kind !== "project" && count >= MAX_EXPLORE_CAPABILITIES) return "limit";
    const explore = [...current, attachment];
    persistExploreAttachments(explore);
    set({ explore });
    return "added";
  },
  consume: (keys) =>
    set((state) => {
      if (keys.length === 0) return state;
      const drop = new Set(keys);
      return { pending: state.pending.filter((entry) => !drop.has(entry.key)) };
    }),
  removeExplore: (kind, ref) =>
    set((state) => {
      const explore = state.explore.filter((entry) => entry.kind !== kind || entry.ref !== ref);
      persistExploreAttachments(explore);
      return { explore };
    }),
  clearExplore: () => {
    persistExploreAttachments([]);
    set({ explore: [] });
  },
  updateExplore: (kind, ref, update) =>
    set((state) => {
      const explore = state.explore.map((entry) =>
        entry.kind === kind && entry.ref === ref ? { ...entry, meta: { ...entry.meta, ...update } } : entry,
      );
      persistExploreAttachments(explore);
      return { explore };
    }),
}));

registerAuthenticatedStateReset("composer-attachment-store", () => {
  persistExploreAttachments([]);
  useComposerAttachmentStore.setState({ pending: [], explore: [] });
});
