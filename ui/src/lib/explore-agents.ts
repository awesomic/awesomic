import type { AgentProvider } from "@/api/agent-session";
import type { AgentModelToggles } from "@/lib/agent-model-toggles";
import { agentModelPickerGroups } from "@/lib/agent-model-toggles";
import { getAgentProviderLabel } from "@/lib/agent-models";
import type { TeamModelAllowlist } from "@/lib/team-model-allowlist";

export interface ExploreAgent {
  id: string;
  title: string;
  description: string;
  provider: AgentProvider;
  providerLabel: string;
  href: string;
}

export interface ExploreAgentGroup {
  provider: AgentProvider;
  label: string;
  agents: ExploreAgent[];
}

export function buildExploreAgentGroups(
  toggles: AgentModelToggles,
  selectedModel: string,
  teamAllowlist: TeamModelAllowlist,
): ExploreAgentGroup[] {
  return agentModelPickerGroups(toggles, selectedModel, teamAllowlist).map((group) => ({
    provider: group.provider,
    label: getAgentProviderLabel(group.provider),
    agents: group.rows.map(({ option }) => ({
      id: option.id,
      title: option.label,
      description: option.hint.bestFor,
      provider: option.provider,
      providerLabel: getAgentProviderLabel(option.provider),
      href: `/explore/agents/${encodeURIComponent(option.id)}`,
    })),
  }));
}
