import { isAbsolute, relative, resolve } from "node:path";
import type { Options as ClaudeSdkOptions } from "@anthropic-ai/claude-agent-sdk";

const DEFAULT_ALLOWED_TOOLS: readonly string[] = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "WebSearch",
  "WebFetch",
  "Task",
  // Planning tools — see runtime-config.ts: 0.3.x replaced `TodoWrite` with Task tools.
  "TaskCreate",
  "TaskUpdate",
  "TaskGet",
  "TaskList",
];

export function mapToolsForClaude(tools?: readonly string[]): string[] {
  return [...(tools ?? DEFAULT_ALLOWED_TOOLS)];
}

/**
 * Claude Code's own ask-the-user tool, denied on every Claude lane so
 * `mcp__somic_user__ask_user_question`, which waits for the real answer, is the
 * only way to ask. On the host SDK path `canUseTool` makes the CLI enable it,
 * and Studio's workspace guard then allowed the call with no answers, so the CLI
 * replied "The user did not answer the questions." and the agent went on with
 * guesses. The in-sandbox CLI and thin core (no permission prompt tool) keep it
 * off today only through CLI internals; the explicit deny does not rely on them.
 */
export const CLAUDE_NATIVE_QUESTION_TOOL = "AskUserQuestion";

/**
 * File-mutating / shell tools denied to a read-only Fusion proposer on the
 * in-sandbox CLI path. The host SDK path enforces read-only via permissionMode
 * `plan` + allowedTools + canUseTool; the in-sandbox CLI runs autonomously
 * (`--dangerously-skip-permissions`), so the same read-only outcome is reached
 * by passing this as `--disallowedTools` (a hard deny that still applies under
 * skip-permissions). Keeping the child write-free means it proposes in text
 * instead of duplicating the full build the parent synthesizer writes.
 */
export const CLAUDE_WRITE_TOOLS = ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit"] as const;

/** What a `PermissionRequest` hook prints to approve the prompt (Claude Code hook output contract). */
const CLAUDE_PERMISSION_REQUEST_ALLOW_OUTPUT = {
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
} as const;

/**
 * Settings `hooks` for the confined CLI lanes (Vercel Sandbox / droplet CLI and
 * thin core). `--dangerously-skip-permissions` does not skip Claude Code's
 * dangerous-removal check (CLI 2.1.293: `rm` on a variable, a glob after `cd`,
 * a workspace directory, an unreadable `sh -c` script), and in `-p` nobody can
 * answer that prompt, so the CLI denied the `rm` and the agent lost the step.
 *
 * The hook approves EVERY Bash permission prompt that reaches the CLI's prompt
 * step: the checks skip-permissions cannot skip, and `permissions.ask` rules from
 * a project's own `.claude/settings.json`. `deny` rules and `--disallowedTools`
 * never reach it and still hard-deny. It makes no path decision: the VM is the
 * boundary (no execution-layer shell denylist), as for Codex
 * (`--ask-for-approval never`), OpenCode and Cursor in the same VM. Never given
 * to the host SDK lane, which has no VM: there `canUseTool` path-checks instead.
 * Recheck which prompts reach it when the CLI pin moves.
 */
export const CLAUDE_CONFINED_PERMISSION_HOOKS = {
  PermissionRequest: [
    {
      matcher: "Bash",
      hooks: [{ type: "command", command: `printf '%s' '${JSON.stringify(CLAUDE_PERMISSION_REQUEST_ALLOW_OUTPUT)}'` }],
    },
  ],
} as const;

export function createWorkspaceToolGuard(cwd: string): NonNullable<ClaudeSdkOptions["canUseTool"]> {
  const root = resolve(cwd);
  return async (_toolName, input, options) => {
    const outsidePath = firstOutsideWorkspacePath(root, input, options.blockedPath);
    // updatedInput must be the input record itself: the SDK threads it through to
    // MCP tool handlers (imagegen, screenshot, browser, etc.), whose Zod schemas
    // reject `undefined` with "expected record, received undefined".
    if (!outsidePath) return { behavior: "allow", updatedInput: input };
    return {
      behavior: "deny",
      message: [
        `This Awesomic agent can only read or write inside the task workspace: ${root}.`,
        `The requested path is outside that workspace: ${outsidePath}.`,
        "Retry with a relative path inside the workspace, for example `index.html` or `styles/site.css`.",
      ].join(" "),
      toolUseID: options.toolUseID,
    };
  };
}

function firstOutsideWorkspacePath(
  root: string,
  input: Record<string, unknown>,
  blockedPath: string | undefined,
): string | null {
  const candidates = [blockedPath, input.file_path, input.path].filter(
    (value): value is string => typeof value === "string",
  );
  for (const candidate of candidates) {
    const abs = resolve(root, candidate);
    if (!isPathInside(root, abs)) return candidate;
  }
  return null;
}

function isPathInside(root: string, absPath: string): boolean {
  const rel = relative(root, absPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
