import { chmod, lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import {
  classifyClaudeAssistantError,
  classifyProviderSubscriptionFailure,
} from "@/agent/provider-auth/failure-classifier.ts";
import { ProviderSubscriptionErrorCode } from "./provider-subscription-contract.ts";
import { parseClaudeSetupToken } from "./provider-subscription-crypto.ts";

export const CLAUDE_SUBSCRIPTION_VALIDATION_TIMEOUT_MS = 60_000;
export const CLAUDE_SUBSCRIPTION_VALIDATION_MODEL = "claude-haiku-5-5";

export type ClaudeSubscriptionValidationQuery = typeof sdkQuery;

export interface ProviderAuthHostLease {
  release(): Promise<void>;
}

export function withClaudeSubscriptionHostLease(
  validate: (input: unknown) => Promise<boolean>,
  acquireHostLease?: () => Promise<ProviderAuthHostLease>,
): (input: unknown) => Promise<boolean> {
  return async (input: unknown): Promise<boolean> => {
    const lease = await acquireHostLease?.();
    try {
      return await validate(input);
    } finally {
      await lease?.release();
    }
  };
}

export function buildClaudeSubscriptionValidationEnv(authHome: string, setupToken: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: authHome,
    CLAUDE_CONFIG_DIR: join(authHome, ".claude"),
    CLAUDE_CODE_OAUTH_TOKEN: setupToken,
    LANG: process.env.LANG ?? "C.UTF-8",
  };
}

/**
 * The CLI ends a refused login with `subtype: "success", is_error: true` and the
 * 401 in `result`, so `subtype` alone accepts a dead token. A plan limit is the
 * one failure that still proves the token: the provider only meters a signed-in
 * account, so that person connects and is told about the limit on their turn.
 * The CLI's structured `assistant.error` member decides first (a team's spent
 * shared budget has no limit wording); the result text is the fallback.
 */
function isPlanLimit(assistantError: string | null, result: unknown): boolean {
  if (assistantError && classifyClaudeAssistantError(assistantError) === ProviderSubscriptionErrorCode.ProviderLimit) {
    return true;
  }
  return (
    typeof result === "string" &&
    classifyProviderSubscriptionFailure(result) === ProviderSubscriptionErrorCode.ProviderLimit
  );
}

export async function validateClaudeSubscriptionSetupToken(
  input: unknown,
  deps: {
    queryFn?: ClaudeSubscriptionValidationQuery;
    timeoutMs?: number;
    authRoot?: string;
  } = {},
): Promise<boolean> {
  const credential = parseClaudeSetupToken(input);
  const queryFn = deps.queryFn ?? sdkQuery;
  const authHome = await mkdtemp(join(deps.authRoot ?? tmpdir(), "awesomic-claude-connect-"));
  await chmod(authHome, 0o700);
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), deps.timeoutMs ?? CLAUDE_SUBSCRIPTION_VALIDATION_TIMEOUT_MS);
  let runningQuery: ReturnType<ClaudeSubscriptionValidationQuery> | undefined;
  let valid = false;
  try {
    runningQuery = queryFn({
      prompt: "Reply with exactly OK.",
      options: {
        abortController,
        allowedTools: [],
        cwd: authHome,
        env: buildClaudeSubscriptionValidationEnv(authHome, credential.setup_token),
        maxTurns: 1,
        model: CLAUDE_SUBSCRIPTION_VALIDATION_MODEL,
        permissionMode: "dontAsk",
        persistSession: false,
        settingSources: [],
        tools: [],
      },
    });
    let assistantError: string | null = null;
    for await (const message of runningQuery) {
      if (message.type === "assistant" && typeof message.error === "string") assistantError = message.error;
      if (message.type === "result") {
        valid =
          message.subtype === "success" && (message.is_error !== true || isPlanLimit(assistantError, message.result));
        break;
      }
    }
  } catch {
    valid = false;
  } finally {
    clearTimeout(timer);
    try {
      runningQuery?.close();
    } catch {
      // Cleanup below is still mandatory when the SDK close path throws.
    }
  }
  await rm(authHome, { recursive: true, force: true });
  try {
    await lstat(authHome);
    throw new Error("Claude validation cleanup left residue");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return valid;
}
