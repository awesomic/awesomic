import { CHAT_CONTEXT_DIRECTORY } from "@/agent/chat-context.ts";
import { LEGACY_PROVIDER_STATE_ROOT } from "@/agent/providers/provider-state-paths.ts";
import { FUSION_CHILD_DIRECTORY, RUNNER_FILESYSTEM_TURNS_DIRECTORY } from "@/runtime/runner-filesystem-policy.ts";

/**
 * Provider-owned trees. A project chat keeps them below its context root; a
 * legacy task-mode chat keeps every provider's state, logins and transcripts
 * included, below `LEGACY_PROVIDER_STATE_ROOT` in its own working tree
 * (`resolveProviderStatePaths`), so that whole root is protected too. A turn's
 * temporary root and a Fusion child's throwaway trees (provider caches, MCP
 * documents with their proxy tokens) are platform state wherever a copy of one
 * appears inside a chat's tree.
 */
const AGENT_CWD_PROVIDER_STATE_DIRECTORIES: ReadonlySet<string> = new Set([
  ".claude",
  ".codex",
  ".codex-home",
  ".cursor",
  ".opencode",
  LEGACY_PROVIDER_STATE_ROOT,
  RUNNER_FILESYSTEM_TURNS_DIRECTORY,
  FUSION_CHILD_DIRECTORY,
]);

const AGENT_CWD_PROVIDER_STATE_FILES: ReadonlySet<string> = new Set([
  ".claude.lock",
  ".session.json",
  ".session.jsonl",
]);

export type AgentCwdPlatformPathDecision = "allow" | "allow-platform-write" | "deny";
export type AgentCwdPlatformPathOperation = "list" | "read" | "write";

export interface AgentCwdPlatformPathInput {
  operation: AgentCwdPlatformPathOperation;
  requestedPath: string;
  resolvedPath?: string;
  ownChatContextSlug: string | null;
}

type AgentCwdPathKind = "ordinary" | "own-context" | "protected";

/**
 * Pure route-boundary policy. Both the caller-visible path and its canonical
 * cwd-relative target participate so a public alias cannot cross into
 * platform state. List/read (including download) expose only ordinary shared
 * paths; write additionally permits the caller's persisted context slug.
 */
export function agentCwdPlatformPathDecision(input: AgentCwdPlatformPathInput): AgentCwdPlatformPathDecision {
  const requestedKind = agentCwdPathKind(input.requestedPath, input.ownChatContextSlug);
  const resolvedKind = agentCwdPathKind(input.resolvedPath ?? input.requestedPath, input.ownChatContextSlug);
  if (requestedKind !== resolvedKind) return "deny";

  if (requestedKind === "ordinary") return "allow";
  if (input.operation === "write" && requestedKind === "own-context") return "allow-platform-write";
  return "deny";
}

/**
 * True when `path` (relative to a chat's working tree, at any depth) is platform
 * state no other chat or viewer may read. Copies and archives of a tree use it to
 * leave out exactly what the Files route refuses to read.
 */
export function isAgentCwdPlatformPath(path: string): boolean {
  return (
    agentCwdPlatformPathDecision({
      operation: "read",
      requestedPath: path,
      resolvedPath: path,
      ownChatContextSlug: null,
    }) === "deny"
  );
}

function agentCwdPathKind(path: string, ownChatContextSlug: string | null): AgentCwdPathKind {
  const segments = path.split(/[/\\]+/).filter(Boolean);
  if (
    segments.some(
      (segment) => AGENT_CWD_PROVIDER_STATE_DIRECTORIES.has(segment) || AGENT_CWD_PROVIDER_STATE_FILES.has(segment),
    )
  ) {
    return "protected";
  }
  if (segments[0] !== CHAT_CONTEXT_DIRECTORY) return "ordinary";
  if (!ownChatContextSlug || segments[1] !== ownChatContextSlug) return "protected";
  return "own-context";
}
