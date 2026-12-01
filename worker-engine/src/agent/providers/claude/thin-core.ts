// Not in the open-source edition. Private source: same path.
// The host Claude path still applies the tool time limits; the thin core itself is not here.
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";

const CLAUDE_TOOL_CEILING_MS = String(Math.min(PROJECT_VM_SESSION_CEILING_MS, 2147483647));

export const CLAUDE_TOOL_TIME_LIMIT_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0",
  BASH_DEFAULT_TIMEOUT_MS: CLAUDE_TOOL_CEILING_MS,
  CLAUDE_CODE_AUTO_BACKGROUND_TIMEOUT_MS: "120000",
  BASH_MAX_TIMEOUT_MS: CLAUDE_TOOL_CEILING_MS,
  CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS: CLAUDE_TOOL_CEILING_MS,
  MCP_TOOL_TIMEOUT: CLAUDE_TOOL_CEILING_MS,
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: CLAUDE_TOOL_CEILING_MS,
};

/** Single-quotes a value for `sh`. Same as the private thin core. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * The shell line that starts the Claude CLI. `exec` makes the CLI replace the shell; a missing or
 * empty token file fails before the CLI runs. Same as the private thin core.
 */
export function buildThinShellCommand(providerInvocation: string, tokenFile?: string): string {
  return tokenFile
    ? `CLAUDE_CODE_OAUTH_TOKEN="$(cat -- ${shellSingleQuote(tokenFile)})" && test -n "$CLAUDE_CODE_OAUTH_TOKEN" && export CLAUDE_CODE_OAUTH_TOKEN && exec ${providerInvocation}`
    : `exec ${providerInvocation}`;
}
