/**
 * One turn's child-agent runner, shared by Agent Fusion (`@codex`/`@claude`
 * tags, before the root runs) and `run_agent` (called by the root while it
 * runs). Both get the same provider adapters, sandbox, server-derived
 * filesystem authority, per-child billing hooks (Studio-funded unless the
 * child runs on the person's own proxy), and the turn's abort signal, so Stop
 * ends every child.
 */

import type { AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import { vercelChatPrincipalForPolicy } from "@/sandbox/backends/vercel-chat-principal.ts";
import type { NormalizedEvent } from "../providers/normalized-event.ts";
import type { AgentProvider } from "../providers/provider.ts";
import { type AgentProviderRegistry, createAgentProviderRegistry } from "../providers/registry.ts";
import { type AgentCallRunner, type AgentCallRunnerOptions, createAgentCallRunner } from "./runner.ts";
import type { SharedTreeChildOwnership } from "./workspace-isolation.ts";

/** The turn inputs a child runner reads; `RunAgentTurnInput` satisfies it. */
interface TurnAgentCallRunnerInput
  extends Pick<
    AgentCallRunnerOptions,
    | "cwd"
    | "chatContextRoot"
    | "maxBudgetUsd"
    | "filesystemPolicy"
    | "sandboxProxyToken"
    | "sandboxProxyTokens"
    | "trialModelPolicy"
    | "workspaceIgnore"
  > {
  abortSignal: AbortSignal;
  sandbox?: AgentCallRunnerOptions["sandbox"];
  agentProviderRegistry?: AgentProviderRegistry;
  onAgentCallUsage?: AgentCallRunnerOptions["onChildUsage"];
  onAgentCallUsageDelta?: AgentCallRunnerOptions["onChildUsageDelta"];
  onAgentCallUnreportedUsage?: AgentCallRunnerOptions["onChildUnreportedUsage"];
  onAgentCallBeforeExecution?: AgentCallRunnerOptions["beforeChildRun"];
  onAgentCallProviderObservation?: AgentCallRunnerOptions["onChildProviderObservation"];
  resolveAgentCallExecutionRoute?: AgentCallRunnerOptions["resolveChildExecutionRoute"];
  resolveAgentCallProviderAuth?: AgentCallRunnerOptions["resolveChildProviderAuth"];
  agentCallHasOwnProxy?: AgentCallRunnerOptions["childHasOwnProxy"];
  runtimeBackendKind?: RuntimeBackendKind;
}

/** On Vercel: the child's own uid, and the parent chat's uid and project group it hands created files back to. */
function vercelSharedTreeChildOwnership(
  parentPolicy: AgentFilesystemPolicy,
): (childPolicy: AgentFilesystemPolicy) => SharedTreeChildOwnership {
  return (childPolicy) => {
    const parent = vercelChatPrincipalForPolicy(parentPolicy);
    return {
      childUid: vercelChatPrincipalForPolicy(childPolicy).uid,
      parentUid: parent.uid,
      projectGid: parent.projectGid,
    };
  };
}

export function createTurnAgentCallRunner(
  input: TurnAgentCallRunnerInput,
  rootProvider: AgentProvider,
  sinks: { onEvent(event: NormalizedEvent): void; onSharedWorkspaceWrite(path: string): void },
): AgentCallRunner {
  return createAgentCallRunner({
    cwd: input.cwd,
    chatContextRoot: input.chatContextRoot,
    registry: input.agentProviderRegistry ?? createAgentProviderRegistry({ [rootProvider.id]: rootProvider }),
    abortSignal: input.abortSignal,
    maxBudgetUsd: input.maxBudgetUsd,
    filesystemPolicy: input.filesystemPolicy,
    // Run children inside the parent turn's sandbox (when present) so they share
    // the same microVM isolation, egress allowlist, and billing boundary as the
    // root, and so Codex does not try to nest its own sandbox on the host worker
    // (AGENTS.md § Conditional gotchas).
    sandbox: input.sandbox ?? null,
    ...(input.sandboxProxyToken !== undefined ? { sandboxProxyToken: input.sandboxProxyToken } : {}),
    ...(input.sandboxProxyTokens !== undefined ? { sandboxProxyTokens: input.sandboxProxyTokens } : {}),
    ...(input.workspaceIgnore ? { workspaceIgnore: input.workspaceIgnore } : {}),
    ...(input.onAgentCallUsage ? { onChildUsage: input.onAgentCallUsage } : {}),
    ...(input.onAgentCallUsageDelta ? { onChildUsageDelta: input.onAgentCallUsageDelta } : {}),
    ...(input.onAgentCallUnreportedUsage ? { onChildUnreportedUsage: input.onAgentCallUnreportedUsage } : {}),
    ...(input.onAgentCallBeforeExecution ? { beforeChildRun: input.onAgentCallBeforeExecution } : {}),
    ...(input.onAgentCallProviderObservation
      ? { onChildProviderObservation: input.onAgentCallProviderObservation }
      : {}),
    ...(input.resolveAgentCallExecutionRoute
      ? { resolveChildExecutionRoute: input.resolveAgentCallExecutionRoute }
      : {}),
    ...(input.resolveAgentCallProviderAuth ? { resolveChildProviderAuth: input.resolveAgentCallProviderAuth } : {}),
    ...(input.agentCallHasOwnProxy ? { childHasOwnProxy: input.agentCallHasOwnProxy } : {}),
    // The free trial's policy for this turn, so every child runs at the tier
    // the trial allows on the child's own model.
    trialModelPolicy: input.trialModelPolicy ?? null,
    // Only a Vercel VM runs each child as its own uid, which is what tells its tree writes from a sibling chat's.
    ...(input.runtimeBackendKind === "vercel" && input.filesystemPolicy
      ? { sharedTreeChildOwnership: vercelSharedTreeChildOwnership(input.filesystemPolicy) }
      : {}),
    onEvent: sinks.onEvent,
    onSharedWorkspaceWrite: sinks.onSharedWorkspaceWrite,
  });
}

/** The turn's one child runner, created on first use with the root provider it falls back to. */
export function lazyTurnAgentCallRunner(
  input: TurnAgentCallRunnerInput,
  sinks: Parameters<typeof createTurnAgentCallRunner>[2],
): (rootProvider: AgentProvider) => AgentCallRunner {
  let runner: AgentCallRunner | null = null;
  return (rootProvider) => {
    runner ??= createTurnAgentCallRunner(input, rootProvider, sinks);
    return runner;
  };
}
