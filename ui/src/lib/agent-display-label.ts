import { AGENT_MODEL_OPTIONS, type AgentProvider, getAgentProviderLabel } from "./agent-models";

/** "Claude Code · Opus 5.5" rather than the wire's "claude · claude-opus-5-5"; unknown ids read as sent. */
export function agentDisplayLabel(agent: { provider: string; model: string }): string {
  const model = AGENT_MODEL_OPTIONS.find((option) => option.id === agent.model)?.label ?? agent.model;
  const provider = getAgentProviderLabel(agent.provider as AgentProvider);
  return model ? `${provider} · ${model}` : provider;
}
