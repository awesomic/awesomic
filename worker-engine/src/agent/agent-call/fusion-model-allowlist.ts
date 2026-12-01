/**
 * The team model allowlist, applied to the models a Fusion turn runs besides
 * the one the person picked.
 *
 * Leading `@codex` / `@claude` tags start child agents, each on the model its
 * tag named (`@claude/claude-opus-5-5`, `@codex use gpt 5.6 sol`) or on its
 * provider's default, and the synthesizer may escalate the root onto a stronger
 * model than the one picked. Admission judging only the picked model left both
 * as a way around the allowlist — for a whole team and for one restricted
 * member alike — so every door that judges the picked model judges these too,
 * against the same plan the turn loop runs (`planFusionPanel`).
 */

import type { AgentProviderId } from "@/shared/types/events.ts";
import {
  assertModelAllowedForTeam,
  isModelAllowedForTeam,
  type TeamModelAllowlist,
} from "../model-capabilities/team-model-allowlist.ts";
import type { AgentReasoningEffort } from "../providers/provider.ts";
import {
  type FusionPanelPlan,
  type FusionSynthesizerUpgrade,
  fusionPanelModel,
  resolveFusionSynthesizerUpgrade,
} from "./fusion-synthesis.ts";

/** Refuse a panel member whose model the allowlist does not permit. Pure: run it before any probe. */
export function assertFusionPanelAllowed(allowlist: TeamModelAllowlist, panel: FusionPanelPlan | null): void {
  for (const member of panel?.accepted ?? []) {
    const model = fusionPanelModel(member);
    assertModelAllowedForTeam(allowlist, model, `@${member.tag} on ${model}`);
  }
}

/**
 * Refuse a synthesizer escalation onto a model the allowlist does not permit.
 *
 * Judged on the root route that will actually run, because that is what the
 * loop escalates from: a root routed onto Cursor has no tier and never
 * escalates. A turn on the person's own subscription never escalates either
 * (`loop.ts`), so the caller skips this check for one.
 */
export function assertFusionSynthesizerAllowed(
  allowlist: TeamModelAllowlist,
  panel: FusionPanelPlan | null,
  root: { provider: AgentProviderId; model: string | undefined; reasoningEffort: AgentReasoningEffort | undefined },
): void {
  if (!panel) return;
  const upgrade = resolveFusionSynthesizerUpgrade({ ...root, panel: panel.accepted });
  if (upgrade) assertModelAllowedForTeam(allowlist, upgrade.model, `Fusion's final answer on ${upgrade.model}`);
}

/**
 * Whether the allowlist permits a resolved synthesizer escalation — the same
 * judgement the doors make above. The turn loop asks it for a saved panel
 * (`fusion-pending-synthesis.ts`), whose upgrade only the parent run that
 * combines it can resolve and no door saw.
 */
export function isFusionSynthesizerUpgradeAllowed(
  allowlist: TeamModelAllowlist,
  upgrade: Pick<FusionSynthesizerUpgrade, "model"> | null,
): boolean {
  return upgrade === null || isModelAllowedForTeam(allowlist, upgrade.model);
}
