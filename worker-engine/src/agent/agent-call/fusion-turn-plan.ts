/**
 * The Agent Fusion fan-out of one turn: plan the panel from the prompt's
 * leading tags, run every proposer in its own throwaway workspace copy, and
 * hand the parent its synthesis prompt.
 *
 * Extracted from `loop.ts` (AGENTS.md § Large-file rule). The loop calls it
 * before the parent provider launches and keeps the settled panel until the
 * parent receives it (`fusion-pending-synthesis.ts`).
 */

import type { AgentExecutionProfile } from "@/agent/execution-profile.ts";
import { fusionTokenUsageOccurrenceKey } from "@/monitoring/token-usage-attempt.ts";
import type { AgentReasoningEffort } from "../providers/provider.ts";
import { AGENT_TAGS } from "./contract.ts";
import type { FusionPanelMember, SettledFusionPanel } from "./fusion-pending-synthesis.ts";
import {
  buildAgentFusionChildPrompt,
  buildAgentFusionRootPrompt,
  orderProposalsForJudge,
  planFusionPanel,
  resolveFusionProposerLenses,
} from "./fusion-synthesis.ts";
import type { AgentCallRunner } from "./runner.ts";

/** Root prompt plus the panel it was synthesized from, for synthesizer escalation. */
export interface AgentFusionTurnPlan {
  prompt: string;
  panel: FusionPanelMember[];
  /** What the fan-out settled, or `null` when this turn ran no panel. */
  settled: SettledFusionPanel | null;
}

export async function runAgentFusionPanel(input: {
  prompt: string;
  executionProfile?: AgentExecutionProfile;
  sessionId: string;
  turnMessageId?: string;
  reportsChildUsage: boolean;
  reasoningEffort?: AgentReasoningEffort;
  runner: () => AgentCallRunner;
}): Promise<AgentFusionTurnPlan> {
  if (input.executionProfile === "human_briefing") return { prompt: input.prompt, panel: [], settled: null };
  const fusionPanel = planFusionPanel(input.prompt);
  if (!fusionPanel) return { prompt: input.prompt, panel: [], settled: null };
  if (input.reportsChildUsage && !input.turnMessageId) {
    throw new Error("Fusion usage callbacks require durable turn message identity");
  }
  const { userPrompt, accepted, dropped } = fusionPanel;
  const lenses = resolveFusionProposerLenses(accepted);

  const results = await input.runner().runMany(
    accepted.map((occurrence, index) => ({
      occurrenceId: occurrence.occurrenceId,
      ...(input.turnMessageId
        ? {
            billingOccurrenceKey: fusionTokenUsageOccurrenceKey(input.turnMessageId, occurrence.index, occurrence.tag),
          }
        : {}),
      provider: AGENT_TAGS[occurrence.tag].provider,
      prompt: buildAgentFusionChildPrompt(userPrompt, lenses[index]),
      model: occurrence.model,
      // Leading composer tags auto-run read-only (plan §4.2/§4.5: workspace_write
      // requires explicit write intent, not the bare @tag). Skills can still
      // request workspace_write via AgentCallInput.mode.
      mode: "read_only" as const,
      // Run each proposer in a throwaway copy of the workspace. read_only is not
      // OS-enforceable for in-sandbox children (Codex forces danger-full-access
      // in the microVM, §4 #15/#23), so isolation — not the mode flag — is what
      // stops the children racing on the shared artifact the parent writes.
      isolateWorkspace: true,
      reasoningEffort: input.reasoningEffort,
    })),
  );
  const prompt = buildAgentFusionRootPrompt(userPrompt, orderProposalsForJudge(results, input.sessionId), {
    droppedParticipants: dropped.length,
  });
  const panel = accepted.map((occurrence) => ({
    tag: occurrence.tag,
    ...(occurrence.model !== undefined ? { model: occurrence.model } : {}),
  }));
  return {
    prompt,
    panel,
    settled: {
      synthesisPrompt: prompt,
      panel,
      finishedProposals: results.filter((result) => result.status === "completed").length,
      totalProposals: results.length,
    },
  };
}
