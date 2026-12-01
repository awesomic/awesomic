import {
  addComposerMention,
  type ComposerMention,
  deserializeComposerMentions,
  pruneComposerMentions,
} from "../../lib/chat-mentions";
import type { PromptAttachmentDraft } from "./ImageAttachmentControl";
import { createPromptDocument, type PromptDocument } from "./prompt-document";
import type { ComposerSelectionSnapshot } from "./use-composer-skills";

/** What a follow-up held by the server took out of the composer, so a cancellation can put all of it back. */
export interface FollowUpComposerSnapshot {
  document: PromptDocument;
  selection: ComposerSelectionSnapshot;
  attachments: readonly PromptAttachmentDraft[];
  /** Mentions picked in `document`; its text holds them as plain `@Name`. */
  mentions?: readonly ComposerMention[];
}

export type ComposerContent = Omit<FollowUpComposerSnapshot, "attachments" | "mentions">;

const RESTORED_FOLLOW_UP_SEPARATOR = "\n\n";

/**
 * A follow-up known only by its wire text: a message sent from the on-screen
 * queue keeps no composer state. Its mention tokens come back as `@Name` with
 * their mentions, so the composer never shows a raw token.
 */
function textOnlyFollowUp(content: string): FollowUpComposerSnapshot {
  const { text, mentions } = deserializeComposerMentions(content);
  return { document: createPromptDocument(text), selection: { skills: [], apps: [] }, attachments: [], mentions };
}

/**
 * The composer once cancelled follow-ups come back whole. Their attachment
 * drafts rejoin the composer through `appendAttachments` — with fresh previews,
 * because the send revoked the old ones — and upload again; a draft the
 * composer refuses (its attachment limit) leaves the document with it.
 */
export function composerWithCancelledFollowUps(
  current: ComposerContent,
  cancelled: ReadonlyArray<{ content: string; composer?: FollowUpComposerSnapshot }>,
  appendAttachments: (drafts: PromptAttachmentDraft[]) => readonly PromptAttachmentDraft[],
  currentMentions: readonly ComposerMention[] = [],
): ComposerContent & { mentions: ComposerMention[] } {
  const snapshots = cancelled.map((prompt) => prompt.composer ?? textOnlyFollowUp(prompt.content));
  const drafts = snapshots
    .flatMap((snapshot) => snapshot.attachments)
    .map((draft) =>
      draft.file && draft.previewUrl ? { ...draft, previewUrl: URL.createObjectURL(draft.file) } : draft,
    );
  const acceptedIds = new Set(appendAttachments(drafts).map((draft) => draft.id));
  const refusedIds = new Set(drafts.filter((draft) => !acceptedIds.has(draft.id)).map((draft) => draft.id));
  const restored = prependCancelledFollowUps(current, snapshots);
  // Each follow-up's picks still present in its text, in sending order, then the composer's own.
  const mentions = [
    ...snapshots.flatMap((snapshot) => pruneComposerMentions(snapshot.document.text, snapshot.mentions ?? [])),
    ...currentMentions,
  ].reduce<ComposerMention[]>(addComposerMention, []);
  return {
    document: { ...restored.document, atoms: restored.document.atoms.filter((atom) => !refusedIds.has(atom.id)) },
    selection: restored.selection,
    mentions,
  };
}

/**
 * The composer after cancelled follow-ups come back: each one's text, inline
 * attachments, skills and apps go before what the composer holds now, in the
 * order they were sent, a blank line apart. Offsets of everything after an
 * inserted follow-up move with its text; a skill or app selected twice is kept once.
 */
export function prependCancelledFollowUps(
  current: ComposerContent,
  cancelled: readonly ComposerContent[],
): ComposerContent {
  return cancelled.reduceRight<ComposerContent>((after, before) => {
    const separator = before.document.text.trim() && after.document.text.trim() ? RESTORED_FOLLOW_UP_SEPARATOR : "";
    const shift = before.document.text.length + separator.length;
    const beforeSkillIds = new Set(before.selection.skills.map((item) => item.skill.id));
    const beforeAppIds = new Set(before.selection.apps.map((app) => app.installationId));
    return {
      document: {
        text: `${before.document.text}${separator}${after.document.text}`,
        atoms: [
          ...before.document.atoms,
          ...after.document.atoms.map((atom) => ({ ...atom, insertAt: atom.insertAt + shift })),
        ],
      },
      selection: {
        skills: [
          ...before.selection.skills,
          ...after.selection.skills
            .filter((item) => !beforeSkillIds.has(item.skill.id))
            .map((item) => ({ ...item, insertAt: item.insertAt + shift })),
        ],
        apps: [
          ...before.selection.apps,
          ...after.selection.apps.filter((app) => !beforeAppIds.has(app.installationId)),
        ],
      },
    };
  }, current);
}
