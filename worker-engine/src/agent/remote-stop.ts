/**
 * Stop across workers. During a release the old (draining) and new worker run
 * side by side, and a Stop press (or a provider account revocation) can reach
 * either one while the turn runs on the other. The worker that takes it
 * publishes the target; every worker ends its own matching live turns.
 */
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";

/**
 * Redis pub/sub channel that carries `{ "kind", "id", "origin" }` for each stop:
 * a Stop press (`kind: "session"`, id = session id) or a revoked provider account
 * (`kind: "provider_account"`, id = account id; every turn using it must end).
 */
export const AGENT_STOP_CHANNEL = "agent-stop";

/** What a stop message can target. A kind not listed here is dropped as malformed. */
export const AGENT_STOP_KINDS = ["session", "provider_account"] as const;
export type AgentStopKind = (typeof AGENT_STOP_KINDS)[number];

/**
 * This process's identity on the channel. The worker that takes a stop already
 * stopped its own turns, so it ignores its own echo; otherwise the echo could
 * abort a follow-up turn that registered in the meantime.
 */
const PROCESS_ORIGIN = randomUUID();

interface RemoteStopLog {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
}

async function publishStop(
  redis: Pick<Redis, "publish">,
  kind: AgentStopKind,
  id: string,
  origin: string,
): Promise<number> {
  // Redis returns how many subscriber connections got it; this worker's own listener is one.
  return Number(await redis.publish(AGENT_STOP_CHANNEL, JSON.stringify({ kind, id, origin })));
}

export function publishAgentStop(
  redis: Pick<Redis, "publish">,
  sessionId: string,
  origin: string = PROCESS_ORIGIN,
): Promise<number> {
  return publishStop(redis, "session", sessionId, origin);
}

/**
 * End every turn using a revoked provider account, on this worker and on any
 * other live worker (release overlap). Local turns are aborted even when the
 * publish fails; resolves to the number of local turns stopped.
 */
export async function interruptProviderAccountEverywhere(
  registry: Pick<AgentInterruptRegistry, "interruptProviderAccount">,
  redis: Pick<Redis, "publish">,
  accountId: string,
  log: Pick<RemoteStopLog, "warn">,
  origin: string = PROCESS_ORIGIN,
): Promise<number> {
  await publishStop(redis, "provider_account", accountId, origin).catch((error: unknown) => {
    log.warn("failed to publish provider account revocation to other workers", {
      account_id: accountId,
      error: String(error),
    });
  });
  return registry.interruptProviderAccount(accountId);
}

export interface AgentStopMessage {
  kind: AgentStopKind;
  id: string;
  origin: string;
}

/** The one parse of a stop message, or null for anything else. */
export function parseAgentStopMessage(message: string): AgentStopMessage | null {
  try {
    const parsed: unknown = JSON.parse(message);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { kind, id, origin } = parsed as { kind?: unknown; id?: unknown; origin?: unknown };
    const knownKind = AGENT_STOP_KINDS.find((k) => k === kind);
    if (!knownKind) return null;
    if (typeof id !== "string" || id.length === 0) return null;
    if (typeof origin !== "string" || origin.length === 0) return null;
    return { kind: knownKind, id, origin };
  } catch {
    return null;
  }
}

/**
 * Subscribe `sub` to stops and end matching local turns. `sub` may already
 * carry other channels; messages for them are ignored here.
 */
export async function attachRemoteStopListener(
  sub: Pick<Redis, "subscribe" | "on">,
  registry: Pick<AgentInterruptRegistry, "interrupt" | "interruptProviderAccount">,
  log: RemoteStopLog,
  origin: string = PROCESS_ORIGIN,
): Promise<void> {
  sub.on("message", (channel: string, message: string) => {
    if (channel !== AGENT_STOP_CHANNEL) return;
    const stop = parseAgentStopMessage(message);
    if (!stop) {
      log.warn("ignored malformed agent stop message", { channel });
      return;
    }
    if (stop.origin === origin) return;
    if (stop.kind === "session") {
      if (registry.interrupt(stop.id)) log.info("stopped a local turn on a remote Stop", { session_id: stop.id });
      return;
    }
    void registry.interruptProviderAccount(stop.id).then((count) => {
      if (count > 0) log.info("stopped local turns of a revoked provider account", { account_id: stop.id, count });
    });
  });
  await sub.subscribe(AGENT_STOP_CHANNEL);
}
