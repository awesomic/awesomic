import type { AgentProviderId } from "@/shared/types/events.ts";
import { ClaudeProvider } from "./claude/adapter.ts";
import { CodexProvider } from "./codex/adapter.ts";
import { CursorProvider } from "./cursor/adapter.ts";
import { OpenCodeProvider } from "./opencode/adapter.ts";
import type { AgentProvider } from "./provider.ts";

export interface AgentProviderRegistry {
  select(provider: AgentProviderId): AgentProvider;
}

export function createAgentProviderRegistry(
  overrides: Partial<Record<AgentProviderId, AgentProvider>> = {},
): AgentProviderRegistry {
  const providers: Record<AgentProviderId, AgentProvider> = {
    claude: overrides.claude ?? new ClaudeProvider(),
    codex: overrides.codex ?? new CodexProvider(),
    opencode: overrides.opencode ?? new OpenCodeProvider(),
    cursor: overrides.cursor ?? new CursorProvider(),
  };

  return {
    select(provider) {
      return providers[provider];
    },
  };
}
