import { AGENT_TURN_ABORT_REASONS, abortAgentTurn } from "../queue/agent-turn-abort-disposition.ts";

export interface AgentInterruptRegistry {
  register(sessionId: string, controller: AbortController): () => void;
  registerTaskTurn(
    taskId: string,
    sessionId: string,
    controller: AbortController,
    settled: Promise<void>,
    options?: { waitForStoppedTurn?: boolean },
  ): (() => void) | null;
  interrupt(sessionId: string): boolean;
  beginTaskDrain(taskId: string, sessionIds: readonly string[]): TaskDrainToken;
  registerProviderAccount(accountId: string, controller: AbortController, settled: Promise<void>): () => void;
  interruptProviderAccount(accountId: string): Promise<number>;
}

export interface TaskDrainToken {
  readonly drained: Promise<void>;
  commit(): void;
  release(): void;
}

export class TaskTurnAdmissionDrainingError extends Error {
  readonly code = "TASK_TURN_ADMISSION_DRAINING";

  constructor(readonly taskId: string) {
    super(`task deletion is draining active turns: ${taskId}`);
    this.name = "TaskTurnAdmissionDrainingError";
  }
}

/**
 * A new turn for this session reached the worker while a turn the user stopped
 * is still unwinding. The caller defers it until that turn has written its
 * terminal status and unregistered, so that write can never land over it.
 */
export class SessionStopUnwindingError extends Error {
  readonly code = "SESSION_STOP_UNWINDING";

  constructor(readonly sessionId: string) {
    super(`stopped turn is still unwinding: ${sessionId}`);
    this.name = "SessionStopUnwindingError";
  }
}

interface RegisteredTaskTurn {
  sessionId: string;
  controller: AbortController;
  settled: Promise<void>;
}

interface TaskDrainState {
  sessionIds: ReadonlySet<string>;
}

interface CommittedTaskTombstone {
  expiresAt: number;
  sessionIds: ReadonlySet<string>;
}

export interface AgentInterruptRegistryOptions {
  maxCommittedTaskTombstones?: number;
  committedTaskTombstoneTtlMs?: number;
  now?: () => number;
}

const DEFAULT_MAX_COMMITTED_TASK_TOMBSTONES = 4_096;
const DEFAULT_COMMITTED_TASK_TOMBSTONE_TTL_MS = 5 * 60_000;

export function createAgentInterruptRegistry(options: AgentInterruptRegistryOptions = {}): AgentInterruptRegistry {
  // A durable turn handoff can briefly have both the releasing owner and the
  // newly admitted owner live. Retain every controller for the session so one
  // Stop aborts the complete overlap instead of whichever registration won a
  // last-writer-wins map race.
  const controllers = new Map<string, Set<AbortController>>();
  const interruptedSessions = new Set<string>();
  const taskTurns = new Map<string, Set<RegisteredTaskTurn>>();
  const taskDrains = new Map<string, TaskDrainState>();
  const committedTaskTombstones = new Map<string, CommittedTaskTombstone>();
  const providerControllers = new Map<string, Set<{ controller: AbortController; settled: Promise<void> }>>();
  const maxCommittedTaskTombstones = options.maxCommittedTaskTombstones ?? DEFAULT_MAX_COMMITTED_TASK_TOMBSTONES;
  const committedTaskTombstoneTtlMs = options.committedTaskTombstoneTtlMs ?? DEFAULT_COMMITTED_TASK_TOMBSTONE_TTL_MS;
  const now = options.now ?? Date.now;

  const purgeCommittedTaskTombstones = () => {
    const currentTime = now();
    for (const [taskId, tombstone] of committedTaskTombstones) {
      if (tombstone.expiresAt <= currentTime) committedTaskTombstones.delete(taskId);
    }
    while (committedTaskTombstones.size > maxCommittedTaskTombstones) {
      const oldestTaskId = committedTaskTombstones.keys().next().value;
      if (typeof oldestTaskId !== "string") break;
      committedTaskTombstones.delete(oldestTaskId);
    }
  };

  const taskIdForDrainingSession = (sessionId: string): string | null => {
    for (const [taskId, drain] of taskDrains) {
      if (drain.sessionIds.has(sessionId)) return taskId;
    }
    return null;
  };

  const isCommittedSession = (sessionId: string): boolean => {
    for (const tombstone of committedTaskTombstones.values()) {
      if (tombstone.sessionIds.has(sessionId)) return true;
    }
    return false;
  };
  const addController = (sessionId: string, controller: AbortController) => {
    const entries = controllers.get(sessionId) ?? new Set<AbortController>();
    entries.add(controller);
    controllers.set(sessionId, entries);
  };
  const removeController = (sessionId: string, controller: AbortController) => {
    const entries = controllers.get(sessionId);
    if (!entries) return;
    entries.delete(controller);
    if (entries.size === 0) {
      controllers.delete(sessionId);
      interruptedSessions.delete(sessionId);
    }
  };

  return {
    register(sessionId, controller) {
      purgeCommittedTaskTombstones();
      const drainingTaskId = taskIdForDrainingSession(sessionId);
      if (drainingTaskId) {
        abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.TaskDrain);
        throw new TaskTurnAdmissionDrainingError(drainingTaskId);
      }
      if (isCommittedSession(sessionId)) {
        abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.TaskDrain);
        return () => {};
      }
      if (interruptedSessions.has(sessionId)) {
        abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.UserStop);
        return () => {};
      }
      addController(sessionId, controller);
      return () => {
        removeController(sessionId, controller);
      };
    },
    registerTaskTurn(taskId, sessionId, controller, settled, options) {
      purgeCommittedTaskTombstones();
      const drainingTaskId = taskDrains.has(taskId) ? taskId : taskIdForDrainingSession(sessionId);
      if (drainingTaskId) {
        abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.TaskDrain);
        throw new TaskTurnAdmissionDrainingError(drainingTaskId);
      }
      if (committedTaskTombstones.has(taskId) || isCommittedSession(sessionId)) {
        abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.TaskDrain);
        return null;
      }
      if (interruptedSessions.has(sessionId)) {
        // A message the user sent behind the stopped turn is new work: it waits
        // for that turn to finish unwinding instead of inheriting its Stop.
        if (options?.waitForStoppedTurn === true) throw new SessionStopUnwindingError(sessionId);
        abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.UserStop);
        return null;
      }

      const entry = { sessionId, controller, settled };
      const entries = taskTurns.get(taskId) ?? new Set();
      entries.add(entry);
      taskTurns.set(taskId, entries);
      addController(sessionId, controller);

      return () => {
        entries.delete(entry);
        if (entries.size === 0) taskTurns.delete(taskId);
        removeController(sessionId, controller);
      };
    },
    interrupt(sessionId) {
      const sessionControllers = controllers.get(sessionId);
      if (!sessionControllers || sessionControllers.size === 0) return false;
      interruptedSessions.add(sessionId);
      for (const controller of sessionControllers) abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.UserStop);
      return true;
    },
    beginTaskDrain(taskId, sessionIds) {
      purgeCommittedTaskTombstones();
      if (taskDrains.has(taskId)) {
        throw new Error(`task deletion drain is already active: ${taskId}`);
      }
      const state: TaskDrainState = { sessionIds: new Set(sessionIds) };
      taskDrains.set(taskId, state);
      const entries = [...(taskTurns.get(taskId) ?? [])];
      for (const entry of entries) abortAgentTurn(entry.controller, AGENT_TURN_ABORT_REASONS.TaskDrain);
      for (const sessionId of sessionIds) {
        const sessionControllers = controllers.get(sessionId);
        if (sessionControllers) {
          for (const controller of sessionControllers) abortAgentTurn(controller, AGENT_TURN_ABORT_REASONS.TaskDrain);
        }
      }

      let drainFinished = false;
      let disposition: "active" | "committed" | "released" = "active";
      const drained = Promise.allSettled(entries.map((entry) => entry.settled)).then(() => {
        drainFinished = true;
      });
      return {
        drained,
        commit() {
          if (disposition !== "active") return;
          if (!drainFinished) throw new Error(`task deletion drain has not settled: ${taskId}`);
          disposition = "committed";
          if (taskDrains.get(taskId) === state) taskDrains.delete(taskId);
          committedTaskTombstones.delete(taskId);
          committedTaskTombstones.set(taskId, {
            expiresAt: now() + committedTaskTombstoneTtlMs,
            sessionIds: state.sessionIds,
          });
          purgeCommittedTaskTombstones();
        },
        release() {
          if (disposition !== "active") return;
          disposition = "released";
          if (taskDrains.get(taskId) === state) taskDrains.delete(taskId);
        },
      };
    },
    registerProviderAccount(accountId, controller, settled) {
      const entry = { controller, settled };
      const entries = providerControllers.get(accountId) ?? new Set();
      entries.add(entry);
      providerControllers.set(accountId, entries);
      return () => {
        entries.delete(entry);
        if (entries.size === 0) providerControllers.delete(accountId);
      };
    },
    async interruptProviderAccount(accountId) {
      const entries = [...(providerControllers.get(accountId) ?? [])];
      for (const entry of entries) {
        entry.controller.abort(new ProviderSubscriptionTurnError(ProviderSubscriptionErrorCode.DisconnectedMidTurn));
      }
      await Promise.allSettled(entries.map((entry) => entry.settled));
      return entries.length;
    },
  };
}

import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import { ProviderSubscriptionErrorCode } from "@/integrations/provider-subscription-contract.ts";
