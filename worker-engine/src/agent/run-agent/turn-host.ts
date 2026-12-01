/**
 * The owning side of `run_agent`: the live turn's handler that turns a request
 * into a real child agent run on this worker.
 *
 * The child runs through the turn's own Agent Fusion runner
 * (`agent-call/turn-runner.ts`), so it gets the same provider adapters, sandbox,
 * filesystem authority, Studio-funded per-child billing, and abort wiring as a
 * Fusion child. What differs is the request: the caller names the provider (it
 * runs exactly that one) and, by default, the child works in the parent's own
 * project folder with write access.
 */

import { randomUUID } from "node:crypto";
import { runAgentTokenUsageOccurrenceKey } from "@/monitoring/token-usage-attempt.ts";
import {
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import { runnerSupportsSharedTreeChild } from "@/runtime/runner-bootstrap.ts";
import { isRunnerRuntimeProvider, type RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { AgentCallInputInit, AgentCallResult } from "../agent-call/contract.ts";
import { type AgentCallRunner, CHILD_LIVE_SPEND_BY_PROVIDER } from "../agent-call/runner.ts";
import type {
  RequestedAgentRoute,
  RequestedAgentRouteResolution,
} from "../model-capabilities/requested-agent-route.ts";
import {
  isRunAgentWait,
  MAX_CONCURRENT_RUN_AGENT_CALLS,
  MAX_RUN_AGENT_ATTEMPTS_PER_TURN,
  MAX_RUN_AGENT_CALLS_PER_TURN,
  RUN_AGENT_CHILD_TIMEOUT_MS,
  RUN_AGENT_WAIT_MS,
  type RunAgentCall,
  type RunAgentOutcome,
  type RunAgentRequest,
  type RunAgentResult,
  type RunAgentStatus,
  type RunAgentSubAgentStatus,
} from "./contract.ts";
import type { RunAgentTurnRegistry } from "./cross-worker.ts";

/** What the worker hands the turn loop so the loop can serve `run_agent` for this turn. */
export interface RunAgentTurnHostInput {
  registry: Pick<RunAgentTurnRegistry, "register">;
  /** Server-side route authority, judged against the turn's author. */
  resolveRoute(request: RunAgentRequest): Promise<RequestedAgentRouteResolution>;
  /** This turn's call counts, shared across every registration of the turn. */
  usage: RunAgentTurnUsage;
  /**
   * The balance gate, asked right before each child starts (after its route is
   * admitted): refuses when the payer's balance is used up, otherwise returns
   * the child's spend ceiling — what the payer really has left, live — or none
   * when nothing bounds it. No share of the balance is set aside per child:
   * every child draws on the one real balance, like any other usage.
   */
  admitChild?(): Promise<RunAgentChildAdmission>;
  /** Releases an in-flight child reservation after the child settles. */
  releaseChild?(): void;
  /**
   * Aborted once the payer's balance runs out while children run: every
   * running child stops and no new one starts.
   */
  balanceExhausted?: AbortSignal;
}

/**
 * `guestCapped`: the ceiling is the guest cap, which only a provider whose
 * spend the runner sees while it runs can be held to (`CHILD_LIVE_SPEND_BY_PROVIDER`).
 */
export type RunAgentChildAdmission =
  | { ok: true; maxBudgetUsd?: number; guestCapped?: true }
  | { ok: false; reason: string };

/** A guest's (a sender outside the project's team) sub-agent never gets more than this, whatever the balance. */
export const RUN_AGENT_GUEST_CHILD_BUDGET_USD = 2;

/** Why a child may not start once the payer's balance is gone. */
export const RUN_AGENT_BALANCE_USED_UP = "No sub-agent can start: the Studio balance for this chat is used up.";

/**
 * Pure: whether a child may start and its spend ceiling. `remainingUsd` is the
 * payer's live remaining balance for this child (undefined when nothing bounds
 * it); the child may spend up to all of it. A guest sender's child is capped
 * at `RUN_AGENT_GUEST_CHILD_BUDGET_USD` on top.
 */
export function runAgentChildAdmission(input: {
  quota: { allowed: boolean; blockReason?: string } | null;
  remainingUsd: number | undefined;
  guest: boolean;
}): RunAgentChildAdmission {
  if (input.quota && !input.quota.allowed) {
    return {
      ok: false,
      reason: `No sub-agent can start: ${input.quota.blockReason ?? "the Studio balance for this chat is used up"}.`,
    };
  }
  const remaining =
    typeof input.remainingUsd === "number" && Number.isFinite(input.remainingUsd) ? input.remainingUsd : undefined;
  if (remaining !== undefined && remaining <= 0) return { ok: false, reason: RUN_AGENT_BALANCE_USED_UP };
  if (input.guest) {
    return {
      ok: true,
      maxBudgetUsd: Math.min(remaining ?? Number.POSITIVE_INFINITY, RUN_AGENT_GUEST_CHILD_BUDGET_USD),
      guestCapped: true,
    };
  }
  return remaining === undefined ? { ok: true } : { ok: true, maxBudgetUsd: remaining };
}

/**
 * Pure: why a guest's capped child may not run on this provider, or null. A
 * provider that reports spend only when it exits (Codex) could run far past
 * the cap before anything sees it, so it is refused rather than left uncapped.
 */
export function guestCappedProviderRefusal(provider: AgentCallResult["provider"]): string | null {
  if (CHILD_LIVE_SPEND_BY_PROVIDER[provider]) return null;
  const allowed = (Object.keys(CHILD_LIVE_SPEND_BY_PROVIDER) as AgentCallResult["provider"][])
    .filter((id) => CHILD_LIVE_SPEND_BY_PROVIDER[id])
    .join(", ");
  return `A sub-agent started by a guest of this project is limited to $${RUN_AGENT_GUEST_CHILD_BUDGET_USD}, and ${provider} reports its spend only when it finishes, so it cannot be held to that limit. Call run_agent again with one of: ${allowed}.`;
}

/**
 * Pure: the child call for one request. The filesystem policy is never chosen
 * here — the runner derives it from the parent's server-side authority — only
 * whether the child shares the parent's tree (writable) or gets the isolated
 * read-only throwaway copy Fusion proposers use.
 */
export function buildRunAgentCallInput(input: {
  request: RunAgentRequest;
  route: RequestedAgentRoute;
  turnMessageId: string;
  occurrenceId: string;
}): AgentCallInputInit {
  return {
    occurrenceId: input.occurrenceId,
    billingOccurrenceKey: runAgentTokenUsageOccurrenceKey(input.turnMessageId, input.occurrenceId),
    provider: input.route.provider,
    model: input.route.model,
    ...(input.route.effort ? { reasoningEffort: input.route.effort } : {}),
    prompt: input.request.prompt,
    mode: input.request.isolated ? "read_only" : "workspace_write",
    isolateWorkspace: input.request.isolated,
    exactProvider: true,
    depth: 1,
    timeoutMs: RUN_AGENT_CHILD_TIMEOUT_MS,
  };
}

/**
 * Pure: why this turn cannot run a sub-agent in its shared project folder, or
 * null when it can. The caller hears it up front, with the isolated alternative,
 * instead of a late confinement failure; nothing falls back silently.
 * - A legacy single-chat (task-mode) workspace has no separable chat context.
 * - A DigitalOcean runtime whose runner predates the `shared_child` policy shape
 *   (`runnerSupportsSharedTreeChild`) would reject it.
 */
export function sharedTreeSubAgentRefusal(input: {
  runtimeBackendKind: RuntimeBackendKind;
  runnerVersion: string | null | undefined;
  filesystemPolicyKind: AgentFilesystemPolicy["kind"] | null;
}): string | null {
  // Fail closed: a turn with no known filesystem authority has nothing that confines a child to its folder.
  if (input.filesystemPolicyKind === null) {
    return "This chat has no confined project folder, so a sub-agent cannot work in it. Call run_agent again with `isolated: true` to give it a read-only copy.";
  }
  if (input.filesystemPolicyKind !== AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY) {
    return "This chat uses an older single-chat workspace, so a sub-agent cannot work in its folder. Call run_agent again with `isolated: true` to give it a read-only copy.";
  }
  if (isRunnerRuntimeProvider(input.runtimeBackendKind) && !runnerSupportsSharedTreeChild(input.runnerVersion)) {
    return "This project's runtime server must be reprovisioned before a sub-agent can work in the project folder. Call run_agent again with `isolated: true` to give it a read-only copy.";
  }
  return null;
}

/** Pure: what the calling agent reads back from one child run. */
function runAgentResultFromCall(result: AgentCallResult, isolated: boolean, agentId: string): RunAgentResult {
  const files = isolated ? [] : (result.dirtyFiles ?? []);
  return {
    status: result.status,
    agent_id: agentId,
    text: result.text || result.errorMessage || "",
    provider: result.provider,
    model: result.model ?? null,
    ...(files.length > 0 ? { files_changed: files } : {}),
  };
}

/**
 * One turn's call counts. Created once per turn by the worker and shared by
 * every handler the loop registers for it, so a sandbox-recovery re-entry
 * (which registers a new handler) cannot reset the caps.
 */
export interface RunAgentTurnUsage {
  started: number;
  active: number;
  /** Every call that passed the started/active caps, refused routes included (`MAX_RUN_AGENT_ATTEMPTS_PER_TURN`). */
  attempts: number;
}

export function createRunAgentTurnUsage(): RunAgentTurnUsage {
  return { started: 0, active: 0, attempts: 0 };
}

/**
 * Pure: how many more sub-agents this turn may start — the lower of the two
 * per-turn caps' remainders. A start still being admitted counts as used until
 * it is refused, so this never promises a start the caps would refuse.
 */
export function runAgentStartsLeft(usage: RunAgentTurnUsage): number {
  return Math.max(
    0,
    Math.min(MAX_RUN_AGENT_CALLS_PER_TURN - usage.started, MAX_RUN_AGENT_ATTEMPTS_PER_TURN - usage.attempts),
  );
}

/** How long the end of a turn waits for its stopped sub-agents to settle before syncing. */
export const RUN_AGENT_STOP_WAIT_MS = 30_000;

/** How long one sub-agent's balance check may take before it is refused. */
export const RUN_AGENT_ADMISSION_TIMEOUT_MS = 10_000;
const STOPPED_ERROR = "The calling turn has stopped.";
/** What a turn at either start limit can still do: waits never count toward them. */
const CAP_REACHED_NEXT_STEP =
  "You can still wait for the sub-agents already started; finish the rest of the work yourself.";
const ADMISSION_TIMEOUT_ERROR = "The billing check timed out. Try again.";
const WAIT_CANCELLED_ERROR = "The wait was cancelled. The sub-agent keeps working: wait again with the same agent_id.";
const QUEUED_WAIT_CANCELLED_ERROR =
  "The wait was cancelled. The sub-agent is still queued and has not started: wait again with the same agent_id.";
/**
 * What a start answers. A dropped wait reaches the agent as its client's own
 * transport error (Codex: `Transport closed`), which names no agent_id and says
 * nothing about the answer being kept, so the start says it next to the id.
 */
const WAIT_FOR_ANSWER_TEXT =
  "Call run_agent with only this agent_id to wait for its answer. If that wait fails or drops (e.g. Transport closed), wait again the same way: the answer is kept for this turn.";
export const RUN_AGENT_STARTED_TEXT = `Started. ${WAIT_FOR_ANSWER_TEXT}`;
const ALREADY_STARTED_TEXT =
  "Already started by the same call in this turn. Call run_agent with only this agent_id to wait for its answer.";
const UNKNOWN_AGENT_ERROR =
  "No running or finished sub-agent has that agent_id in this turn: a sub-agent stops when the turn that started it ends (or a restart stops it). Start it again if you still need its work.";
/** Why a writing sub-agent has not started: the one shared folder takes one writer at a time (`agent-call/runner.ts`). */
const WRITER_QUEUE_REASON =
  "another sub-agent is writing in this project folder, and sub-agents that write there run one at a time";
/** What a start answers when the sub-agent had to queue behind another writer. */
export const RUN_AGENT_QUEUED_START_TEXT = `Queued, not started yet: ${WRITER_QUEUE_REASON}. It starts when the folder is free, unless your turn ends first, or Studio's balance runs out for a Studio-funded sub-agent. ${WAIT_FOR_ANSWER_TEXT}`;

/** Pure: "45s", "12m 5s". */
function formatQueuedFor(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/**
 * Pure: what a wait answers while the sub-agent still queues for the shared
 * folder. It has done nothing yet, so it never reads "Still working". It
 * cannot be cancelled on its own, so the caller hears that it will still start
 * and change the files it was given; only the end of the turn, or Studio's
 * balance running out for a Studio-funded one, stops it first.
 */
export function runAgentQueuedWaitText(queuedForMs: number): string {
  return `Queued for ${formatQueuedFor(queuedForMs)}, not started yet: ${WRITER_QUEUE_REASON}. Wait again with the same agent_id. It cannot be cancelled on its own: once the folder is free it starts and works on the files it was given, unless your turn ends first, or Studio's balance runs out for a Studio-funded sub-agent; either stops it.`;
}

/** Pure: whole seconds a child has queued, as the wire carries it. */
function queuedForSeconds(queuedForMs: number): number {
  return Math.max(0, Math.floor(queuedForMs / 1000));
}

/** A started child: its answer once it settles, kept for every later wait. */
interface StartedChild {
  provider: AgentCallResult["provider"];
  model: string | null;
  answer: Promise<RunAgentResult>;
  /** `running` until the answer settles, then the answer's status. */
  status: RunAgentStatus;
  /** Set by the runner while the child queues behind another writer for the shared folder. */
  queue: WriterQueue;
}

/** Since when a child queues behind another writer; null once it runs, or when it never queued. */
interface WriterQueue {
  sinceMs: number | null;
}

/**
 * Pure: the identity of one start within a turn. A caller whose start answer was
 * lost (a dropped connection, a relay that gave up before the owner heard it)
 * sends the same call again; that call must find the child already started, not
 * pay for a second one. Derived from the call itself, because the only other id
 * on the wire (the MCP tool-use id) changes when the agent retries and only one
 * provider sends it.
 */
function runAgentStartKey(request: RunAgentRequest): string {
  return JSON.stringify([
    request.prompt,
    request.agent ?? null,
    request.model ?? null,
    request.effort ?? null,
    request.isolated,
  ]);
}

/** Resolves with the child's answer, or null when `waitMs` passes first or `signal` aborts. */
async function waitForAnswer(child: StartedChild, waitMs: number, signal: AbortSignal): Promise<RunAgentResult | null> {
  if (signal.aborted) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let listener: (() => void) | undefined;
  const gaveUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    listener = () => resolve(null);
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([child.answer, gaveUp]);
  } finally {
    clearTimeout(timer);
    if (listener) signal.removeEventListener("abort", listener);
  }
}

/** Resolves with `onStop` when `signal` aborts first, else with `work`; never leaves a listener behind. */
async function raceStop<T, S>(work: Promise<T>, signal: AbortSignal, onStop: S): Promise<T | S> {
  if (signal.aborted) return onStop;
  let listener: (() => void) | undefined;
  const stopped = new Promise<S>((resolve) => {
    listener = () => resolve(onStop);
    signal.addEventListener("abort", listener, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    if (listener) signal.removeEventListener("abort", listener);
  }
}

/**
 * A finished child's final answer. The turn posts it into the chat as an
 * assistant message under the child's own model (so it shows the child's
 * logo), the same way the root's replies appear; the child itself never gets
 * a credential to write to the chat.
 */
export interface RunAgentChildReply {
  occurrenceId: string;
  provider: AgentCallResult["provider"];
  model: string | null;
  text: string;
}

/** The per-turn handler: caps, route, balance, run. */
export function createRunAgentTurnHandler(deps: {
  turnMessageId: string;
  runner: Pick<AgentCallRunner, "run">;
  resolveRoute: RunAgentTurnHostInput["resolveRoute"];
  admitChild?: RunAgentTurnHostInput["admitChild"];
  /** Releases the child's slot in the balance once its turn is over. */
  releaseChild?: RunAgentTurnHostInput["releaseChild"];
  balanceExhausted?: AbortSignal;
  usage: RunAgentTurnUsage;
  /** Aborted when the turn ends on any path; stops every child. */
  hostSignal: AbortSignal;
  createOccurrenceId?: () => string;
  /** How long one balance check may take before it is refused. */
  admissionTimeoutMs?: number;
  /** A child's final answer, to post into the chat as its own message. */
  onChildReply?: (reply: RunAgentChildReply) => void;
  /** The longest one wait holds its call (`RUN_AGENT_WAIT_MS`). */
  waitMs?: number;
  /** Told about every child that starts, so the turn's end can wait for it to settle. */
  trackChild?: (settled: Promise<unknown>) => void;
  /** Clock seam for focused tests. */
  now?: () => number;
}): (call: RunAgentCall, signal: AbortSignal) => Promise<RunAgentOutcome> {
  const now = deps.now ?? Date.now;
  const { usage } = deps;
  // Every child this turn started, by agent_id: a lost wait never loses the answer.
  const children = new Map<string, StartedChild>();
  // Every start in flight or launched, by `runAgentStartKey`: the same start again joins it.
  // A refused start frees its key at once; a launched one when a wait names its agent_id,
  // because from then on the caller holds the id and the same start again is new work.
  const starts = new Map<string, Promise<RunAgentOutcome>>();
  const startKeyRelease = new Map<string, () => void>();
  // Every answer carries the turn's remaining starts, read as it returns, so the caller plans within the cap,
  // and where the turn's other sub-agents stand: a caller whose wait dropped (a client-side transport error
  // carries no agent_id) learns at its next call that an answer is kept for it.
  const withStartsLeft = (result: RunAgentResult): RunAgentResult => {
    const others = [...children]
      .filter(([agentId]) => agentId !== result.agent_id)
      .map(
        ([agentId, child]): RunAgentSubAgentStatus => ({
          agent_id: agentId,
          status: child.status,
          // A sibling still waiting for the folder: `running` (what every worker reads) and since when it queues.
          ...(child.status === "running" && child.queue.sinceMs !== null
            ? { queued_for_seconds: queuedForSeconds(now() - child.queue.sinceMs) }
            : {}),
        }),
      );
    return {
      ...result,
      starts_left: runAgentStartsLeft(usage),
      ...(others.length > 0 ? { other_sub_agents: others } : {}),
    };
  };
  const wait = async (agentId: string, signal: AbortSignal): Promise<RunAgentOutcome> => {
    const child = children.get(agentId);
    if (!child) return { ok: false, error: UNKNOWN_AGENT_ERROR };
    startKeyRelease.get(agentId)?.();
    startKeyRelease.delete(agentId);
    let answer = await waitForAnswer(
      child,
      deps.waitMs ?? RUN_AGENT_WAIT_MS,
      AbortSignal.any([signal, deps.hostSignal]),
    );
    // The turn's end stops its children: the wait reads the stopped answer, or a stop, within the turn's stop wait.
    if (!answer && deps.hostSignal.aborted && !signal.aborted) {
      answer = await waitForAnswer(child, RUN_AGENT_STOP_WAIT_MS, signal);
      if (!answer) return { ok: false, error: STOPPED_ERROR };
    }
    if (answer) return { ok: true, result: withStartsLeft(answer) };
    if (signal.aborted) {
      return { ok: false, error: child.queue.sinceMs === null ? WAIT_CANCELLED_ERROR : QUEUED_WAIT_CANCELLED_ERROR };
    }
    return {
      ok: true,
      result: withStartsLeft({
        status: "running",
        agent_id: agentId,
        text:
          child.queue.sinceMs === null
            ? "Still working. Wait again with the same agent_id."
            : runAgentQueuedWaitText(now() - child.queue.sinceMs),
        provider: child.provider,
        model: child.model,
      }),
    };
  };
  const start = async (request: RunAgentRequest, signal: AbortSignal): Promise<RunAgentOutcome> => {
    const key = runAgentStartKey(request);
    for (let prior = starts.get(key); prior; prior = starts.get(key)) {
      const outcome = await raceStop(prior, AbortSignal.any([signal, deps.hostSignal]), "stopped" as const).catch(
        () => null,
      );
      if (outcome === "stopped") return { ok: false, error: STOPPED_ERROR };
      if (outcome?.ok) return { ok: true, result: withStartsLeft({ ...outcome.result, text: ALREADY_STARTED_TEXT }) };
      // That start launched nothing: this call starts the work itself.
      if (starts.get(key) === prior) starts.delete(key);
    }
    const attempt = launch(request, signal);
    starts.set(key, attempt);
    const forget = () => {
      if (starts.get(key) === attempt) starts.delete(key);
    };
    void attempt.then((outcome) => {
      const agentId = outcome.ok ? outcome.result.agent_id : undefined;
      if (agentId && children.has(agentId)) startKeyRelease.set(agentId, forget);
      else forget();
    }, forget);
    return attempt;
  };
  const launch = async (request: RunAgentRequest, signal: AbortSignal): Promise<RunAgentOutcome> => {
    if (deps.hostSignal.aborted || signal.aborted) return { ok: false, error: STOPPED_ERROR };
    if (deps.balanceExhausted?.aborted) return { ok: false, error: RUN_AGENT_BALANCE_USED_UP };
    if (usage.attempts >= MAX_RUN_AGENT_ATTEMPTS_PER_TURN) {
      return {
        ok: false,
        error: `This turn already called run_agent ${MAX_RUN_AGENT_ATTEMPTS_PER_TURN} times, the most one turn may. ${CAP_REACHED_NEXT_STEP}`,
      };
    }
    if (usage.started >= MAX_RUN_AGENT_CALLS_PER_TURN) {
      return {
        ok: false,
        error: `This turn already started ${MAX_RUN_AGENT_CALLS_PER_TURN} sub-agents, the most one turn may. ${CAP_REACHED_NEXT_STEP}`,
      };
    }
    if (usage.active >= MAX_CONCURRENT_RUN_AGENT_CALLS) {
      return {
        ok: false,
        error: `${MAX_CONCURRENT_RUN_AGENT_CALLS} sub-agents are already running in this turn. Wait for one to finish.`,
      };
    }
    // Only a call that passed the caps above counts as an attempt; a refused route still does.
    usage.attempts += 1;
    // Counted before the awaits, so parallel calls cannot all pass the caps at once.
    usage.started += 1;
    usage.active += 1;
    // Set once a child really starts; from then on the child itself gives its slots back.
    let launched = false;
    let childReservation = false;
    try {
      // Before launch the caller may still withdraw; a started child stops only with the turn or the balance.
      const childStop = AbortSignal.any([deps.hostSignal, ...(deps.balanceExhausted ? [deps.balanceExhausted] : [])]);
      const stopSignal = AbortSignal.any([signal, childStop]);
      const stoppedError = (): string => (deps.balanceExhausted?.aborted ? RUN_AGENT_BALANCE_USED_UP : STOPPED_ERROR);
      const resolved = await raceStop(deps.resolveRoute(request), stopSignal, "stopped" as const);
      if (resolved === "stopped") return { ok: false, error: stoppedError() };
      if (!resolved.ok) return { ok: false, error: resolved.reason };
      // The balance is read live now, not the one the turn started with.
      let admission: RunAgentChildAdmission | "stopped" = { ok: true };
      if (deps.admitChild) {
        childReservation = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<RunAgentChildAdmission>((resolve) => {
          timer = setTimeout(
            () => resolve({ ok: false, reason: ADMISSION_TIMEOUT_ERROR }),
            deps.admissionTimeoutMs ?? RUN_AGENT_ADMISSION_TIMEOUT_MS,
          );
        });
        try {
          admission = await raceStop(Promise.race([deps.admitChild(), timedOut]), stopSignal, "stopped" as const);
        } finally {
          clearTimeout(timer);
        }
      }
      if (admission === "stopped" || stopSignal.aborted) return { ok: false, error: stoppedError() };
      if (!admission.ok) return { ok: false, error: admission.reason };
      const uncapped = admission.guestCapped ? guestCappedProviderRefusal(resolved.route.provider) : null;
      if (uncapped) return { ok: false, error: uncapped };
      const call = buildRunAgentCallInput({
        request,
        route: resolved.route,
        turnMessageId: deps.turnMessageId,
        occurrenceId: (deps.createOccurrenceId ?? randomUUID)(),
      });
      const maxBudgetUsd = admission.maxBudgetUsd;
      const releaseReservation = childReservation;
      // Set by the runner as the child queues behind another writer, cleared when it starts.
      const queue: WriterQueue = { sinceMs: null };
      const answer = (async (): Promise<RunAgentResult> => {
        try {
          let result: AgentCallResult;
          try {
            // The balance stops only a Studio-funded child: one on the person's own proxy spends none of it.
            result = await deps.runner.run(call, {
              abortSignal: deps.hostSignal,
              onWriterQueue: (state) => {
                if (state === "queued") queue.sinceMs = now();
                else if (state === "acquired") queue.sinceMs = null;
              },
              ...(deps.balanceExhausted ? { studioBalanceExhausted: deps.balanceExhausted } : {}),
              ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
            });
          } catch (error) {
            return {
              status: "failed",
              agent_id: call.occurrenceId,
              text: `The sub-agent could not start: ${error instanceof Error ? error.message : String(error)}`,
              provider: resolved.route.provider,
              model: resolved.route.model,
            };
          }
          if (result.status === "completed" && result.finalText) {
            deps.onChildReply?.({
              occurrenceId: call.occurrenceId,
              provider: result.provider,
              model: result.model ?? null,
              text: result.finalText,
            });
          }
          // A child the balance stopped says so to the caller, instead of a bare stop.
          // Only a child the balance stopped: the turn's own Stop, or a child on the person's proxy, is not one.
          if (deps.balanceExhausted?.aborted && !deps.hostSignal.aborted && result.status === "interrupted") {
            result = { ...result, errorMessage: "Stopped: the Studio balance for this chat is used up." };
          }
          return runAgentResultFromCall(result, request.isolated, call.occurrenceId);
        } finally {
          usage.active -= 1;
          if (releaseReservation) deps.releaseChild?.();
        }
      })();
      // A wait reads a failure; nobody waiting must not make it an unhandled rejection.
      void answer.catch(() => undefined);
      // From here the child owns its slots and gives them back when it settles.
      launched = true;
      const child: StartedChild = {
        provider: resolved.route.provider,
        model: resolved.route.model,
        answer,
        status: "running",
        queue,
      };
      // A child stopped while it queued settles without ever being told `acquired`: it queues no longer.
      void answer.then(
        (settled) => {
          child.status = settled.status;
          queue.sinceMs = null;
        },
        () => {
          child.status = "failed";
          queue.sinceMs = null;
        },
      );
      children.set(call.occurrenceId, child);
      deps.trackChild?.(answer);
      return {
        ok: true,
        result: withStartsLeft({
          status: "running",
          agent_id: call.occurrenceId,
          text: queue.sinceMs === null ? RUN_AGENT_STARTED_TEXT : RUN_AGENT_QUEUED_START_TEXT,
          provider: resolved.route.provider,
          model: resolved.route.model,
        }),
      };
    } finally {
      if (!launched) {
        usage.active -= 1;
        if (childReservation) deps.releaseChild?.();
        // A call that never launched a child does not count against the turn.
        usage.started -= 1;
      }
    }
  };
  return (call, signal) => (isRunAgentWait(call) ? wait(call.agent_id, signal) : start(call, signal));
}

export interface RunAgentTurnHostHandle {
  /**
   * Stop serving the turn, abort every running child, and wait (at most
   * `RUN_AGENT_STOP_WAIT_MS`) for them to settle, so no child writes after the
   * turn's sync. Idempotent.
   */
  stop(): Promise<void>;
}

/** Serve `run_agent` for this live turn until `stop` is called. */
export function registerRunAgentTurnHost(
  host: RunAgentTurnHostInput,
  turn: {
    sessionId: string;
    turnMessageId: string;
    runner: Pick<AgentCallRunner, "run">;
    turnSignal: AbortSignal;
    stopWaitMs?: number;
    onChildReply?: (reply: RunAgentChildReply) => void;
  },
): RunAgentTurnHostHandle {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (turn.turnSignal.aborted) abort();
  else turn.turnSignal.addEventListener("abort", abort, { once: true });
  const inFlight = new Set<Promise<unknown>>();
  const track = (pending: Promise<unknown>) => {
    inFlight.add(pending);
    void pending.finally(() => inFlight.delete(pending)).catch(() => undefined);
  };
  const handle = createRunAgentTurnHandler({
    turnMessageId: turn.turnMessageId,
    runner: turn.runner,
    resolveRoute: host.resolveRoute,
    ...(host.admitChild ? { admitChild: host.admitChild } : {}),
    ...(host.releaseChild ? { releaseChild: host.releaseChild } : {}),
    ...(host.balanceExhausted ? { balanceExhausted: host.balanceExhausted } : {}),
    ...(turn.onChildReply ? { onChildReply: turn.onChildReply } : {}),
    usage: host.usage,
    hostSignal: controller.signal,
    trackChild: track,
  });
  const unregister = host.registry.register(turn.turnMessageId, {
    sessionId: turn.sessionId,
    run(request, signal) {
      const call = handle(request, signal);
      track(call);
      return call;
    },
  });
  let stopping: Promise<void> | null = null;
  return {
    stop() {
      stopping ??= (async () => {
        unregister();
        turn.turnSignal.removeEventListener("abort", abort);
        controller.abort();
        if (inFlight.size === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, turn.stopWaitMs ?? RUN_AGENT_STOP_WAIT_MS);
          }),
        ]);
        clearTimeout(timer);
      })();
      return stopping;
    },
  };
}
