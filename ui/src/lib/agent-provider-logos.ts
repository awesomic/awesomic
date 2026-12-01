import claudeCodeLogo from "@/assets/provider-logos/claude-code.svg";
import codexLogo from "@/assets/provider-logos/codex.svg";
import opencodeLogo from "@/assets/provider-logos/opencode.svg";
import type { AgentProvider } from "../api/agent-session";

/** The mark an agent runtime shows next to its work: the chat avatar and the live card's agent rows. */
export const AGENT_PROVIDER_LOGOS = {
  claude: claudeCodeLogo,
  codex: codexLogo,
  opencode: opencodeLogo,
  // Cursor is backend routing for GPT-5.5 — users picked it under the Codex
  // brand, so cursor sessions keep that mark.
  cursor: codexLogo,
} as const satisfies Record<AgentProvider, string>;

/** The name read out for each mark; Cursor keeps the Codex brand its mark shows. */
export const AGENT_PROVIDER_NAMES = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Codex",
} as const satisfies Record<AgentProvider, string>;
