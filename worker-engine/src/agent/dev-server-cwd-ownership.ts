import { resolve } from "node:path";
import { WorkerError } from "@/shared/index.ts";

export const AGENT_DEV_SERVER_CWD_BUSY_CODE = "AGENT_DEV_SERVER_CWD_BUSY";
const CONFIG_MUTATION_OWNER_LABEL = "config-mutation";

interface AgentDevServerCwdMutationQueue {
  sessionId: string | undefined;
  pending: number;
  tail: Promise<void>;
}

/** Resolves spelling-only cwd aliases before app-runtime ownership checks. */
export function normalizeAgentDevServerCwdPath(cwdPath: string): string {
  return resolve(cwdPath);
}

/** A retryable conflict: another session owns this project runtime cwd. */
export class AgentDevServerCwdBusyError extends WorkerError {
  public readonly cwdPath: string;
  public readonly ownerSessionId: string;

  constructor(cwdPath: string, ownerSessionId: string) {
    super(
      "Another session owns this app runtime workspace; stop it there or retry after it exits",
      AGENT_DEV_SERVER_CWD_BUSY_CODE,
      409,
    );
    this.name = "AgentDevServerCwdBusyError";
    this.cwdPath = cwdPath;
    this.ownerSessionId = ownerSessionId;
  }
}

/**
 * Process-local ownership for the host/Docker app runtime. The same normalized
 * project cwd can only be used by one live session at a time, so install,
 * server lifecycle, and somic.runtime.json edits share one lock boundary.
 */
export class AgentDevServerCwdOwnership {
  private readonly runtimeOwners = new Map<string, string>();
  private readonly mutationQueues = new Map<string, AgentDevServerCwdMutationQueue>();

  async acquire(cwdPath: string, sessionId: string): Promise<string> {
    const normalizedCwdPath = normalizeAgentDevServerCwdPath(cwdPath);
    for (;;) {
      const ownerSessionId = this.runtimeOwners.get(normalizedCwdPath);
      if (ownerSessionId) {
        if (ownerSessionId === sessionId) return normalizedCwdPath;
        throw new AgentDevServerCwdBusyError(normalizedCwdPath, ownerSessionId);
      }

      const mutationQueue = this.mutationQueues.get(normalizedCwdPath);
      if (!mutationQueue) {
        this.runtimeOwners.set(normalizedCwdPath, sessionId);
        return normalizedCwdPath;
      }
      if (mutationQueue.sessionId !== sessionId) {
        throw new AgentDevServerCwdBusyError(normalizedCwdPath, mutationQueue.sessionId ?? CONFIG_MUTATION_OWNER_LABEL);
      }

      // A same-session Start linearizes after every mutation already queued
      // ahead of it. Re-check after each tail because another same-owner write
      // may have joined the FIFO while the previous turn was still running.
      await mutationQueue.tail;
    }
  }

  async withMutation<T>(
    cwdPath: string,
    sessionId: string | undefined,
    mutate: (normalizedCwdPath: string) => Promise<T>,
  ): Promise<T> {
    const normalizedCwdPath = normalizeAgentDevServerCwdPath(cwdPath);
    const runtimeOwnerSessionId = this.runtimeOwners.get(normalizedCwdPath);
    if (runtimeOwnerSessionId && runtimeOwnerSessionId !== sessionId) {
      throw new AgentDevServerCwdBusyError(normalizedCwdPath, runtimeOwnerSessionId);
    }

    let queue = this.mutationQueues.get(normalizedCwdPath);
    if (queue && queue.sessionId !== sessionId) {
      throw new AgentDevServerCwdBusyError(normalizedCwdPath, queue.sessionId ?? CONFIG_MUTATION_OWNER_LABEL);
    }
    if (!queue) {
      queue = { sessionId, pending: 0, tail: Promise.resolve() };
      this.mutationQueues.set(normalizedCwdPath, queue);
    }

    const previous = queue.tail;
    let finishTurn: () => void = () => {};
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    queue.pending += 1;
    queue.tail = previous.then(() => turn);
    try {
      await previous;
      return await mutate(normalizedCwdPath);
    } finally {
      finishTurn();
      queue.pending -= 1;
      if (queue.pending === 0 && this.mutationQueues.get(normalizedCwdPath) === queue) {
        this.mutationQueues.delete(normalizedCwdPath);
      }
    }
  }

  release(cwdPath: string, sessionId: string): void {
    const normalizedCwdPath = normalizeAgentDevServerCwdPath(cwdPath);
    if (this.runtimeOwners.get(normalizedCwdPath) === sessionId) this.runtimeOwners.delete(normalizedCwdPath);
  }
}

export const defaultAgentDevServerCwdOwnership = new AgentDevServerCwdOwnership();
