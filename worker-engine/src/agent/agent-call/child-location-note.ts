import {
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
} from "../../runtime/agent-filesystem-policy.ts";

/**
 * Where a sub-agent runs, told to the sub-agent itself.
 *
 * The calling agent writes the child's prompt and names files by the paths it
 * sees. Two kinds of those paths cannot be opened by the child:
 * - an isolated child works in a copy at another path, and the caller's own
 *   folder is outside the child's filesystem authority (its own uid on Vercel,
 *   Landlock on the host and DigitalOcean);
 * - a child under a filesystem policy is kept out of the caller's private
 *   temporary and context folders (they hold its provider state and tool
 *   credentials).
 * Codex then starts the command in that folder and gets only "Failed to create
 * unified exec process: Permission denied (os error 13)", which names no path,
 * so the model retried the same folder (production 28.10–02.11: all 15 such
 * results came from sub-agents given one of these paths).
 */
export const CHILD_LOCATION_NOTE_HEADING = "Where you run (set by Studio, not by the calling agent):";

export interface ChildLocation {
  /** The folder the caller works in; an isolated child's copy is made from it. */
  callerCwd: string;
  /** The folder the child works in: the caller's for a shared child, the copy for an isolated one. */
  childCwd: string;
  /** The caller's private folders the child cannot read (server-derived; empty without a policy). */
  callerPrivateRoots: readonly string[];
}

export function withChildLocationNote(prompt: string, location: ChildLocation): string {
  const lines: string[] = [];
  if (location.childCwd !== location.callerCwd) {
    lines.push(
      `- The calling agent's folder \`${location.callerCwd}\` is copied for you at \`${location.childCwd}\`: for a path under \`${location.callerCwd}\`, use the same path under \`${location.childCwd}\` (folders the project's \`ignore\` keeps out of Files may be missing from the copy).`,
    );
  }
  if (location.callerPrivateRoots.length > 0) {
    const roots = location.callerPrivateRoots.map((root) => `\`${root}\``).join(", ");
    lines.push(
      `- ${roots} belong to the calling agent and are not readable from here. If the task needs a file from there, say so in your answer instead of retrying.`,
    );
  }
  if (lines.length === 0) return prompt;
  return [CHILD_LOCATION_NOTE_HEADING, ...lines, "", prompt].join("\n");
}

/**
 * The caller's private folders under its filesystem policy: its turn temp (its
 * `$TMPDIR`) and, for a project chat, its chat context. No policy, no claim.
 */
export function callerPrivateRoots(policy: AgentFilesystemPolicy | undefined): string[] {
  if (!policy) return [];
  return policy.kind === AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY
    ? [policy.temporaryRoot, policy.contextRoot]
    : [policy.temporaryRoot];
}
