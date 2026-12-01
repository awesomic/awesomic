import type { AgentEventEnvelope, PersonalConnectionMark } from "@/shared/types/events.ts";

/**
 * In a chat other people can open, the agent may use the turn author's own
 * connected apps, personal Agent Tools, personal keychain keys and personal
 * GitHub token — never another member's. Every tool call that can reach one is
 * stamped with `personal_connection` so everyone reading the chat sees whose
 * connection ran (the UI rings the app's logo).
 *
 * The worker builds one policy per turn from what it actually delivered; the
 * turn executor stamps each matching `tool_use` envelope before it is stored
 * and published. The field is snake_case on the wire like the rest of the API;
 * the UI's case conversion reads it as `personalConnection`.
 *
 * Keys and the GitHub token sit in every command's environment, so a script
 * can use them without naming them: every shell command of such a turn is
 * marked, never only the ones that spell a key out.
 */

export interface PersonalConnectionPolicy {
  ownerName: string | null;
  /** Every MCP server key mounted this turn → whether it acts through the author's own connection. */
  servers: ReadonlyMap<string, "app" | "agent_tool" | null>;
  /** At least one of the author's personal keychain keys reached this turn. */
  keys: boolean;
  /** The author's personal GitHub token reached this turn. */
  github: boolean;
}

export interface PersonalConnectionPolicyInput {
  /** More than one person can open the chat (`resolveTurnAudience`). */
  sharedChat: boolean;
  ownerName: string | null;
  /** Every MCP server key the provider receives this turn. */
  mountedServerKeys: readonly string[];
  /** The `apps` server key: its connections are always the author's own. */
  appsServerKey: string;
  agentTools: readonly { runtimeServerKey: string | null; personal: boolean }[];
  keychainNames: readonly { scope: string | null; delivery: string }[];
  githubToken: boolean;
}

/** Null when nothing needs marking: a chat only its author can open, or no personal credential delivered. */
export function buildPersonalConnectionPolicy(input: PersonalConnectionPolicyInput): PersonalConnectionPolicy | null {
  if (!input.sharedChat) return null;
  const personalTools = new Set(
    input.agentTools.flatMap((tool) => (tool.personal && tool.runtimeServerKey ? [tool.runtimeServerKey] : [])),
  );
  const servers = new Map<string, "app" | "agent_tool" | null>();
  for (const key of input.mountedServerKeys) {
    servers.set(key, key === input.appsServerKey ? "app" : personalTools.has(key) ? "agent_tool" : null);
  }
  const keys = input.keychainNames.some(
    (entry) => entry.scope === "user" && (entry.delivery === "readable" || entry.delivery === "sealed"),
  );
  const anyServer = [...servers.values()].some((kind) => kind !== null);
  if (!anyServer && !keys && !input.githubToken) return null;
  return { ownerName: input.ownerName, servers, keys, github: input.githubToken };
}

const MCP_PREFIX = "mcp__";
const MCP_SEPARATOR = "__";
/**
 * A command that reaches GitHub with the turn's token: a git network command, a
 * GitHub CLI subcommand (`gh` reads `$GH_TOKEN` without naming it), `$GH_TOKEN`
 * or the API host.
 */
const GITHUB_COMMAND =
  /\bgit\s+(?:push|pull|fetch|clone|ls-remote|submodule)\b|\bgh\s+[a-z]|\$\{?GH_TOKEN\b|api\.github\.com/;

/**
 * The kind of the server that owns an MCP tool. Server keys may themselves
 * contain `__`, so the longest mounted key that prefixes the name owns it
 * (the rule `allowedMcpToolNamesForServer` uses) — a team `tool_foo__bar` is
 * never mistaken for a personal `tool_foo`.
 */
function mcpServerKind(toolName: string, servers: PersonalConnectionPolicy["servers"]): "app" | "agent_tool" | null {
  if (!toolName.startsWith(MCP_PREFIX)) return null;
  let owner: string | null = null;
  for (const serverKey of servers.keys()) {
    if (!toolName.startsWith(`${MCP_PREFIX}${serverKey}${MCP_SEPARATOR}`)) continue;
    if (owner === null || serverKey.length > owner.length) owner = serverKey;
  }
  return owner === null ? null : (servers.get(owner) ?? null);
}

/** The shell command a tool call runs, whatever the provider calls the tool: its `command`/`cmd` field. */
function commandText(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const fields = input as Record<string, unknown>;
  const command = fields.command ?? fields.cmd;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) return command.join(" ");
  return null;
}

/** Which personal credential one tool call could use, if any. */
export function personalConnectionForToolUse(
  policy: PersonalConnectionPolicy | null | undefined,
  toolName: string,
  input: unknown,
): PersonalConnectionMark | null {
  if (!policy) return null;
  const serverKind = mcpServerKind(toolName, policy.servers);
  if (serverKind) return { kind: serverKind, owner_name: policy.ownerName };
  const command = commandText(input);
  if (command === null) return null;
  if (policy.github && (GITHUB_COMMAND.test(command) || !policy.keys)) {
    return { kind: "github", owner_name: policy.ownerName };
  }
  return policy.keys ? { kind: "key", owner_name: policy.ownerName } : null;
}

/** The envelope with its `tool_use` content stamped when the call could use a personal credential; otherwise unchanged. */
export function markPersonalConnectionUse(
  env: AgentEventEnvelope,
  policy: PersonalConnectionPolicy | null | undefined,
): AgentEventEnvelope {
  if (!policy || env.content.type !== "tool_use") return env;
  const mark = personalConnectionForToolUse(policy, env.content.toolName, env.content.input);
  if (!mark) return env;
  return { ...env, content: { ...env.content, personal_connection: mark } };
}
