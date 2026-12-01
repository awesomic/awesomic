import type { ReactElement } from "react";
import { ClaudeCodeIcon, CodexIcon, GoogleDeepMindIcon, OpenCodeIcon, SpaceXAIIcon, ZAIIcon } from "@/components/icons";
import type { AgentModelId, AgentProvider } from "@/lib/agent-models";

/**
 * The logo next to an agent model: the model picker, its trigger, and the composer "@" menu.
 * Cursor runs a mixed catalog, so its exclusive models use the underlying model provider's
 * mark rather than one shared Cursor/Codex mark.
 */
export function AgentModelBrandIcon({ model }: { model: { id: AgentModelId; provider: AgentProvider } }): ReactElement {
  if (model.id === "cursor/gemini-3.8-flash-high" || model.id === "cursor/gemini-3.1-pro")
    return <GoogleDeepMindIcon className="size-3.5 shrink-0" />;
  if (model.id === "cursor/cursor-grok-4.6-high" || model.id === "cursor/grok-4.7-high")
    return <SpaceXAIIcon className="size-3.5 shrink-0 rounded-xs" />;
  if (model.id === "cursor/glm-5.2-max") return <ZAIIcon className="size-3.5 shrink-0 rounded-xs" />;
  // The Codex flower reads smaller at a given box, so it renders a touch larger
  // to balance the Claude mark. Cursor-routed native GPT models remain Codex.
  if (model.provider === "codex" || model.provider === "cursor")
    return <CodexIcon className="size-4.5 shrink-0 rounded-xs" />;
  if (model.provider === "opencode") return <OpenCodeIcon className="size-3.5 shrink-0 rounded-xs" />;
  return <ClaudeCodeIcon className="size-3.5 shrink-0 rounded-xs" />;
}
