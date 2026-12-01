import type { AgentProviderId } from "@/shared/types/events.ts";
import type { AgentReasoningEffort } from "../providers/provider.ts";
import { assertSelectableModel } from "../turn-start.ts";

export const AGENT_CALL_MODES = ["read_only", "workspace_write"] as const;
export type AgentCallMode = (typeof AGENT_CALL_MODES)[number];

const AGENT_CALL_STATUSES = ["completed", "failed", "interrupted", "timed_out"] as const;
export type AgentCallStatus = (typeof AGENT_CALL_STATUSES)[number];

/**
 * Every registered provider can run as a child agent, keyed by provider rather
 * than by the composer's typed tags: `run_agent` reaches all four, while the
 * typed Fusion tags below stay the two Release 1 handles.
 */
const AGENT_CALL_PROVIDERS = ["claude", "codex", "cursor", "opencode"] as const satisfies readonly AgentProviderId[];

/** The typed composer tags (`@codex`, `@claude`) and the provider each one starts. */
export const AGENT_TAGS = {
  codex: { provider: "codex" },
  claude: { provider: "claude" },
} as const satisfies Record<string, { provider: AgentProviderId }>;

export type AgentTag = keyof typeof AGENT_TAGS;

export const AGENT_TAG_HANDLES = Object.keys(AGENT_TAGS) as AgentTag[];
const MAX_AGENT_CALL_DEPTH = 1;

export interface AgentTagOccurrence {
  occurrenceId: string;
  tag: AgentTag;
  rawText: string;
  index: number;
  model?: string;
}

export interface UnknownAgentTagOccurrence {
  rawText: string;
  tag: string;
  index: number;
}

export interface AgentCallInput {
  occurrenceId: string;
  /** Stable server-owned billing identity; separate from the ephemeral child/session id. */
  billingOccurrenceKey?: string;
  provider: AgentProviderId;
  prompt: string;
  mode: AgentCallMode;
  model?: string;
  reasoningEffort?: AgentReasoningEffort;
  timeoutMs?: number;
  skills?: string[];
  depth: number;
  /**
   * Run this child in a throwaway COPY of the parent workspace instead of the
   * shared task cwd. Set by the Fusion dispatch for read-only proposers so they
   * cannot mutate the shared artifact the parent writes, and so two children
   * never race on the same file (Pattern A). Generic agent-calls leave it unset.
   */
  isolateWorkspace?: boolean;
  /**
   * Run exactly the requested provider: the Cursor-first execution route is
   * bound to it (`bindingLocked`). Set by `run_agent`, whose caller named the
   * agent it wants; Fusion tags leave it unset and keep their routing.
   */
  exactProvider?: boolean;
}

export type AgentCallInputInit = Omit<AgentCallInput, "mode" | "depth"> & {
  mode?: AgentCallMode;
  depth?: number;
};

export interface AgentCallResult {
  occurrenceId: string;
  /** The provider that ran (Fusion children may be routed onto Cursor). */
  provider: AgentProviderId;
  /** The model the child reported running, or the one it was started on. */
  model?: string;
  status: AgentCallStatus;
  text: string;
  /** The child's last assistant message: its final answer, without the narration before it. */
  finalText?: string;
  transcriptRef?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
    reasoningTokens?: number;
    costUsd?: number;
  };
  errorMessage?: string;
  dirtyFiles?: string[];
}

export function isAgentTag(value: string): value is AgentTag {
  return Object.hasOwn(AGENT_TAGS, value);
}

export function isAgentCallMode(value: unknown): value is AgentCallMode {
  return typeof value === "string" && (AGENT_CALL_MODES as readonly string[]).includes(value);
}

export function isAgentCallStatus(value: unknown): value is AgentCallStatus {
  return typeof value === "string" && (AGENT_CALL_STATUSES as readonly string[]).includes(value);
}

function isAgentCallProvider(value: unknown): value is AgentProviderId {
  return typeof value === "string" && (AGENT_CALL_PROVIDERS as readonly string[]).includes(value);
}

export function createAgentCallInput(input: AgentCallInputInit): AgentCallInput {
  if (!isAgentCallProvider(input.provider)) throw new Error(`Unknown AgentCall provider: ${String(input.provider)}`);
  const mode = input.mode ?? "read_only";
  if (!isAgentCallMode(mode)) {
    throw new Error(`Unknown AgentCall mode for ${input.provider}: ${String(mode)}`);
  }
  assertSelectableModel(input.model, input.provider);
  const depth = input.depth ?? 0;
  if (depth > MAX_AGENT_CALL_DEPTH) {
    throw new Error(`AgentCall recursion depth exceeded: ${depth} > ${MAX_AGENT_CALL_DEPTH}`);
  }
  return {
    ...input,
    mode,
    depth,
  };
}
