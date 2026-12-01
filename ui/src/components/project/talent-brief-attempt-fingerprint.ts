// Relative imports: the `@/` alias flakes for newly-added modules under `bun test`
// (AGENTS.md § Conditional gotchas), silently dropping this file's tests.
import type { AgentProvider } from "../../api/agent-session";
import type { AgentReasoningEffort } from "../../lib/agent-models";
import type { ImageModelId } from "../../lib/image-models";
import type { ComposerExploreAttachment } from "../../stores/composer-attachment-store";
import type { PromptAttachmentDraft } from "../prompt/ImageAttachmentControl";
import type { PromptDocument } from "../prompt/prompt-document";
import { fileIdentity } from "./new-chat-draft-helpers";
import type { TaskResponsibility } from "./responsibility-segmented-control";

/**
 * Builds the fingerprint that decides whether a new-task submission continues the previous
 * attempt or starts a fresh one. Two submissions share an attempt only when every field that
 * reaches the worker is identical; any difference (a changed pinned task type, an edited body,
 * a new upload) must produce a different string so the composer mints a new idempotency key
 * instead of reusing one the worker would reject.
 *
 * Field order is part of the contract: the string is compared for equality across renders, so
 * it must stay stable. Keep it deterministic and add new inputs at a fixed position.
 */
export function buildTalentBriefAttemptFingerprint({
  responsibility,
  pinnedTaskTypeId,
  preferredTalentId,
  teammateId = null,
  projectId,
  submittedDocument,
  provider,
  trendItemId,
  model,
  reasoningEffort,
  imageModel,
  promptAttachments,
  explore = [],
  workItemId = null,
  plannerDescription = null,
}: {
  responsibility: TaskResponsibility;
  /** The task type pinned on the next Talent brief; null leaves the choice to the briefing agent. */
  pinnedTaskTypeId: string | null;
  /** The talent the brief is addressed to; null is Best match. */
  preferredTalentId: string | null;
  /** The teammate the task is assigned to; a different teammate is a new task. */
  teammateId?: string | null;
  projectId: string;
  /** The trimmed prompt document actually sent, not the live editor state. */
  submittedDocument: PromptDocument;
  provider: AgentProvider;
  trendItemId: string | null;
  model: string;
  reasoningEffort: AgentReasoningEffort;
  imageModel: ImageModelId;
  promptAttachments: PromptAttachmentDraft[];
  /** Explore chips queued in the composer; a changed chip set is a new attempt. */
  explore?: readonly ComposerExploreAttachment[];
  /** The work item a Talent brief starts from; another work item is another brief create. */
  workItemId?: string | null;
  /** The Planner's confirmed description (#5162): the worker refuses a create key reused for another. */
  plannerDescription?: string | null;
}): string {
  return JSON.stringify({
    responsibility,
    // The worker refuses a create key reused for another pinned type or talent, so either is a new attempt.
    pinnedTaskTypeId,
    preferredTalentId,
    teammateId,
    projectId,
    body: submittedDocument.text,
    provider,
    trendItemId,
    model,
    reasoningEffort,
    imageModel,
    atoms: submittedDocument.atoms,
    drafts: promptAttachments.map((draft) => ({
      id: draft.id,
      name: draft.file?.name ?? draft.existing?.name,
      size: draft.file?.size ?? null,
      sourceIdentity: fileIdentity(draft.file),
      sourceType: draft.file?.type ?? null,
      sourceLastModified: draft.file?.lastModified ?? null,
      maskSize: draft.maskFile?.size ?? null,
      maskIdentity: fileIdentity(draft.maskFile),
      revision: draft.revision ?? 0,
      fileId: draft.existing?.fileId ?? null,
    })),
    explore,
    workItemId,
    ...(plannerDescription !== null ? { plannerDescription } : {}),
  });
}
