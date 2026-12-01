import { relative } from "node:path";
import type { AgentProviderId } from "../../shared/types/events.ts";

export const SOMIC_AGENT_CAPABILITY_ROOT_ENV = "SOMIC_AGENT_CAPABILITY_ROOT";
export const CANONICAL_SKILL_COMMAND_PREFIX = "./.codex/skills/";
export const CANONICAL_SCOPED_SKILL_COMMAND_PREFIX = `\${${SOMIC_AGENT_CAPABILITY_ROOT_ENV}:-.}/.codex/skills/`;

export const PROVIDER_SKILL_COMMAND_PREFIX: Record<AgentProviderId, string> = {
  claude: "./.claude/skills/",
  codex: CANONICAL_SKILL_COMMAND_PREFIX,
  opencode: "./.opencode/skills/",
  // Cursor currently reuses the canonical skill tree (no dedicated `.cursor/`
  // copy yet), so the command-path rewrite is a no-op. Revisit with a dedicated
  // tree + §4 #28 parity test once cursor-agent's skill convention is verified
  // against a real CLI (the key-testing step).
  cursor: CANONICAL_SKILL_COMMAND_PREFIX,
};

export const PROVIDER_SCOPED_SKILL_COMMAND_PREFIX: Record<AgentProviderId, string> = {
  claude: `\${${SOMIC_AGENT_CAPABILITY_ROOT_ENV}:-.}/.claude/skills/`,
  codex: CANONICAL_SCOPED_SKILL_COMMAND_PREFIX,
  opencode: `\${${SOMIC_AGENT_CAPABILITY_ROOT_ENV}:-.}/.opencode/skills/`,
  cursor: CANONICAL_SCOPED_SKILL_COMMAND_PREFIX,
};

/** The dot-directory below the capability root that holds each provider's skill tree. */
export const PROVIDER_SKILL_DIRECTORY: Record<AgentProviderId, ".claude" | ".codex" | ".opencode"> = {
  claude: ".claude",
  codex: ".codex",
  opencode: ".opencode",
  cursor: ".codex",
};

/**
 * A skill file as the agent must open it from its working directory. Studio's
 * skill trees live in the chat's capability root (the private chat context in
 * a project), not the project folder the agent runs in, so a bare
 * `./.codex/skills/...` names a file that is not there. Every prompt that tells
 * an agent where a skill file is goes through this one cwd-relative form.
 */
export function providerSkillPathFromCwd(
  provider: AgentProviderId,
  cwd: string,
  capabilityRoot: string,
  skillRelativePath: string,
): string {
  const capabilityPrefix = relative(cwd, capabilityRoot).split("\\").join("/");
  const providerPath = capabilityPrefix
    ? `${capabilityPrefix}/${PROVIDER_SKILL_DIRECTORY[provider]}`
    : PROVIDER_SKILL_DIRECTORY[provider];
  return `./${providerPath}/skills/${skillRelativePath}`;
}

export function isSkillMarkdownPath(path: string): boolean {
  return path === "SKILL.md" || path.endsWith("/SKILL.md");
}

export function rewriteProviderSkillCommandPaths(content: string, provider: AgentProviderId): string {
  const prefix = PROVIDER_SKILL_COMMAND_PREFIX[provider];
  const scopedPrefix = PROVIDER_SCOPED_SKILL_COMMAND_PREFIX[provider];
  return content
    .split(CANONICAL_SCOPED_SKILL_COMMAND_PREFIX)
    .join(scopedPrefix)
    .split(CANONICAL_SKILL_COMMAND_PREFIX)
    .join(prefix);
}
