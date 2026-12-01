import { useVariationStore } from "../stores/variation-store";
import { PHASE, PHASE_RE } from "./phases";

const VARIANT_PHASE_RE = PHASE_RE.VARIANT;

/**
 * The revision editor always outputs to this phase. Hardcoded because the
 * phase isn't known at submit-time, only on SSE completion.
 */
export const REVISION_HEAD_PHASE = PHASE.REVISION_EDIT;

export function isVariantPhase(phase: string | null | undefined): boolean {
  return typeof phase === "string" && VARIANT_PHASE_RE.test(phase);
}

/**
 * Figure out which original variant a revise is being made against.
 *
 *  - If the user is viewing a raw variant (artifactPhase = "ui_design_vN"),
 *    that variant IS the source.
 *  - If the user is viewing a revision (revision_edit + a run id that some
 *    variantHeads entry already points at), follow the chain back to the
 *    variant phase at the root.
 *
 * Returns null when the current view isn't tied to any variant — e.g. a
 * non-variant flow or a revision whose source wasn't a variant.
 */
export function resolveSourceVariant(
  taskId: string,
  artifactPhase: string | null | undefined,
  artifactRunId: string | null | undefined,
): string | null {
  if (isVariantPhase(artifactPhase)) return artifactPhase as string;
  if (!artifactRunId) return null;
  return useVariationStore.getState().findSourceVariant(taskId, artifactRunId);
}

/**
 * Record a revision run as the new head for whichever variant it was edited
 * from. No-op when the edit wasn't variant-anchored.
 */
export function recordVariantHead(taskId: string, sourceVariantPhase: string | null, revisionRunId: string): void {
  if (!sourceVariantPhase) return;
  useVariationStore.getState().setVariantHead(taskId, sourceVariantPhase, {
    runId: revisionRunId,
    phase: REVISION_HEAD_PHASE,
  });
}

/**
 * Resolve the artifact pin to send with a revision — the run+phase the user
 * was actually viewing, not whatever the task store currently thinks.
 *
 * Polling (`fetchTasks`) routinely clobbers `task.artifactPhase` from a
 * variant preview ("ui_design_v2") back to the server's priority-based view
 * ("polish" for a variants run with a selected final). Without this helper,
 * submit paths read the clobbered phase, send the wrong pin, revisions land
 * on the selected variant instead of the one the user was looking at, and
 * `recordVariantHead` no-ops — so later variant switches show the original.
 *
 * The session-only `lastPreviewedVariant` map survives polling and wins.
 */
export function resolveArtifactPin(
  taskId: string,
  fallbackRunId: string | null | undefined,
  fallbackPhase: string | null | undefined,
): { runId: string | null; phase: string | null } {
  const override = useVariationStore.getState().lastPreviewedVariant[taskId];
  if (override) return { runId: override.runId, phase: override.phase };
  return { runId: fallbackRunId ?? null, phase: fallbackPhase ?? null };
}
