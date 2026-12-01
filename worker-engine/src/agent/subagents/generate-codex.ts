import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SUBAGENT_SKILL_MAP } from "../capabilities/metadata.ts";
import { CANONICAL_SCOPED_SKILL_COMMAND_PREFIX } from "../capabilities/provider-skill-paths.ts";
import { BASH_STOP_PROCESS_RULE } from "../stop-own-process-rule.ts";
import type { CanonicalAgent } from "./capability-loader.ts";

/**
 * Codex discovers custom agents as `*.toml` files in an `agents/` folder beside
 * a config layer it loads. A project chat's capability root `.codex` is the
 * CLI's CODEX_HOME (a personal-subscription turn's per-turn home links its
 * `agents/` there, `codex/personal-sessions.ts`), so
 * `<capability-root>/.codex/agents/<name>.toml` lands in the user layer's
 * `agents/` and each file becomes a `spawn_agent` role. Codex
 * skips any other extension, which is why the earlier `.md` files never reached
 * the model (issue #3888).
 */
export function codexAgentRoleFileName(agentName: string): string {
  return `${agentName}.toml`;
}

export async function generateCodexAgents(
  agents: readonly CanonicalAgent[],
  root = join(process.cwd(), ".codex/agents"),
): Promise<string[]> {
  await mkdir(root, { recursive: true });
  const written: string[] = [];
  for (const agent of agents) {
    const path = join(root, codexAgentRoleFileName(agent.name));
    await writeFile(path, renderCodexAgent(agent), "utf-8");
    written.push(path);
  }
  return written;
}

/**
 * One Codex agent-role file: `name`, `description` (what the root reads to pick
 * a role), an optional `model` pin, and `developer_instructions` (the role's
 * prompt). Codex ignores session keys such as sandbox or MCP config in a role
 * file, so Studio writes none.
 */
export function renderCodexAgent(agent: CanonicalAgent): string {
  return [
    `name = ${tomlBasicString(agent.name)}`,
    `description = ${tomlBasicString(agent.description)}`,
    // No pin means the subagent runs the model the user picked for this turn. Canonical
    // agents ship no `models.codex`, so the key is normally absent; a pin exists only
    // for a deliberate per-agent override.
    ...(agent.models.codex ? [`model = ${tomlBasicString(agent.models.codex)}`] : []),
    `developer_instructions = ${tomlMultilineBasicString(renderCodexAgentInstructions(agent))}`,
    "",
  ].join("\n");
}

function renderCodexAgentInstructions(agent: CanonicalAgent): string {
  const skills = SUBAGENT_SKILL_MAP[agent.name] ?? [];
  return [
    "## Tools",
    agent.tools.join(", "),
    "",
    ...(skills.length > 0
      ? [
          "## Skill Handbooks",
          "Read these when planning related work:",
          // These files are written once per chat, not per cwd, so they name the
          // skill through the capability-root variable every agent shell carries.
          ...skills.map((skill) => `- ${CANONICAL_SCOPED_SKILL_COMMAND_PREFIX}${skill}/SKILL.md`),
          "",
        ]
      : []),
    "## Instructions",
    agent.prompt,
    "",
    ...(agent.tools.includes("Bash") ? ["## Stopping processes", BASH_STOP_PROCESS_RULE, ""] : []),
  ].join("\n");
}

/** TOML forbids raw control characters other than tab (and, in multi-line strings, LF). */
function escapeTomlControl(value: string, keepNewlines: boolean): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\n" && keepNewlines) out += char;
    else if (char === "\t") out += char;
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    else out += char;
  }
  return out;
}

function tomlBasicString(value: string): string {
  return `"${escapeTomlControl(value.replaceAll("\\", "\\\\").replaceAll('"', '\\"'), false)}"`;
}

/**
 * A multi-line basic string keeps the instructions readable in the file. Only a
 * quote that starts a run of three, or that would touch the closing delimiter,
 * is escaped, so no run can close the string early; the value starts on the
 * line after the opening delimiter, which TOML trims.
 */
function tomlMultilineBasicString(value: string): string {
  const escaped = escapeTomlControl(value.replaceAll("\\", "\\\\"), true).replace(/"(?="")|"$/g, '\\"');
  return `"""\n${escaped}"""`;
}
