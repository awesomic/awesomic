/**
 * Project-scoped pub/sub for ephemeral UI events (URL crawl status,
 * future project-level lifecycle). Distinct from event-bus.ts which is
 * bound to a specific runId and persists every envelope to PostgreSQL.
 *
 * The crawl banner only needs the most recent state — if the user
 * reloaded after we published, the GET project endpoint serves as the
 * consistency rail. So we skip EventStore + seq-generator and publish
 * straight to a Redis channel: `project:{projectId}:events`.
 *
 * Architecture mirrors event-bus.ts: one subClient owned by the bus,
 * routes incoming messages by channel to per-project callback sets so
 * SSE handlers don't each need their own Redis connection.
 */

import { posix } from "node:path";
import type Redis from "ioredis";
import { BROWSER_TABS_CHANGED_EVENT } from "@/shared/browser-contract.ts";
import { createLogger } from "@/shared/logger.ts";
import { isValidUUID } from "@/shared/validation.ts";

const log = createLogger("project-event-bus");

export interface ProjectEvent {
  type: string;
  payload: Record<string, unknown>;
}

export const PROJECT_FILE_READY_EVENT_TYPE = "project_file_ready";
export const PROJECT_FILE_READY_MAX_PATHS = 100;
export const PROJECT_FILE_READY_MAX_PATH_LENGTH = 1024;

/**
 * Hint that the project's chat list changed outside this browser (an agent
 * created, archived or posted into a chat). No payload: the UI refetches its
 * list through the authorized task API.
 */
export const PROJECT_CHATS_CHANGED_EVENT_TYPE = "project_chats_changed";

/** Wire type the UI listens to for "Starting the project computer…". */
export const PROJECT_COMPUTER_STATUS_EVENT_TYPE = "project_computer_status";
export const PROJECT_COMPUTER_STATUSES = ["starting", "ready", "failed"] as const;
export type ProjectComputerStatus = (typeof PROJECT_COMPUTER_STATUSES)[number];

/** `{ type: "project_computer_status", payload: { status } }`: the project VM is being created, is up, or could not start. */
export function buildProjectComputerStatusEvent(status: ProjectComputerStatus): ProjectEvent {
  return { type: PROJECT_COMPUTER_STATUS_EVENT_TYPE, payload: { status } };
}

/**
 * A person's in-app browser tabs changed (opened, closed or navigated by the
 * app or their agent). Every member's devices receive it; only the owner's
 * refetch their tabs through the authorized browser API. No tab data rides on it.
 */
export const BROWSER_TABS_CHANGED_EVENT_TYPE = BROWSER_TABS_CHANGED_EVENT;

/** `{ type: "browser_tabs_changed", payload: { project_id, owner_user_id } }`. */
export function buildBrowserTabsChangedEvent(input: { projectId: string; ownerUserId: string }): ProjectEvent {
  return {
    type: BROWSER_TABS_CHANGED_EVENT_TYPE,
    payload: { project_id: input.projectId, owner_user_id: input.ownerUserId },
  };
}

export interface ProjectFileReadyEventInput {
  taskId: string;
  sessionId: string;
  paths: readonly string[];
}

/**
 * Build the bounded, hint-only project-file readiness contract. The event does
 * not carry bytes, durable ids, versions, or authorization state; consumers
 * must refetch through the existing authorized APIs.
 */
export function buildProjectFileReadyEvent(input: ProjectFileReadyEventInput): ProjectEvent | null {
  if (!isValidUUID(input.taskId) || !isValidUUID(input.sessionId)) return null;
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const path of input.paths) {
    if (paths.length >= PROJECT_FILE_READY_MAX_PATHS) break;
    if (!isNormalizedProjectFileReadyPath(path) || seen.has(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  if (paths.length === 0) return null;
  return {
    type: PROJECT_FILE_READY_EVENT_TYPE,
    payload: {
      task_id: input.taskId,
      session_id: input.sessionId,
      paths,
    },
  };
}

function isNormalizedProjectFileReadyPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= PROJECT_FILE_READY_MAX_PATH_LENGTH &&
    path.trim() === path &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    posix.normalize(path) === path &&
    path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
  );
}

export interface ProjectEventEnvelope extends ProjectEvent {
  /** Server-side wall clock when the event was published. */
  ts: string;
}

export type ProjectEventCallback = (envelope: ProjectEventEnvelope) => void;

export interface ProjectEventBus {
  publish(projectId: string, event: ProjectEvent): Promise<void>;
  subscribe(projectId: string, callback: ProjectEventCallback): Promise<void>;
  unsubscribe(projectId: string, callback: ProjectEventCallback): Promise<void>;
  shutdown(): Promise<void>;
}

function channelKey(projectId: string): string {
  return `project:${projectId}:events`;
}

export function createProjectEventBus(pubClient: Redis, subClient: Redis): ProjectEventBus {
  const subscriptions = new Map<string, Set<ProjectEventCallback>>();

  subClient.on("message", (channel: string, message: string) => {
    const parts = channel.split(":");
    if (parts.length !== 3 || parts[0] !== "project" || parts[2] !== "events") return;
    const projectId = parts[1];
    if (!projectId) return;

    const callbacks = subscriptions.get(projectId);
    if (!callbacks || callbacks.size === 0) return;

    let envelope: ProjectEventEnvelope;
    try {
      envelope = JSON.parse(message) as ProjectEventEnvelope;
    } catch {
      log.warn("project event parse failed", { channel });
      return;
    }
    for (const cb of Array.from(callbacks)) {
      try {
        cb(envelope);
      } catch (err) {
        log.warn("project event callback threw", { project_id: projectId, error: String(err) });
      }
    }
  });

  return {
    async publish(projectId: string, event: ProjectEvent): Promise<void> {
      const envelope: ProjectEventEnvelope = { ...event, ts: new Date().toISOString() };
      try {
        await pubClient.publish(channelKey(projectId), JSON.stringify(envelope));
      } catch (err) {
        log.error("publish project event failed", { project_id: projectId, error: String(err) });
      }
    },

    async subscribe(projectId: string, callback: ProjectEventCallback): Promise<void> {
      let callbacks = subscriptions.get(projectId);
      const isFirst = !callbacks;
      if (!callbacks) {
        callbacks = new Set();
        subscriptions.set(projectId, callbacks);
      }
      callbacks.add(callback);
      if (!isFirst) return;
      try {
        await subClient.subscribe(channelKey(projectId));
      } catch (err) {
        callbacks.delete(callback);
        if (callbacks.size === 0) subscriptions.delete(projectId);
        throw err;
      }
    },

    async unsubscribe(projectId: string, callback: ProjectEventCallback): Promise<void> {
      const callbacks = subscriptions.get(projectId);
      if (!callbacks) return;
      callbacks.delete(callback);
      if (callbacks.size > 0) return;
      subscriptions.delete(projectId);
      try {
        await subClient.unsubscribe(channelKey(projectId));
      } catch (err) {
        log.warn("project unsubscribe failed", { project_id: projectId, error: String(err) });
      }
    },

    async shutdown(): Promise<void> {
      const ids = Array.from(subscriptions.keys());
      subscriptions.clear();
      for (const id of ids) {
        try {
          await subClient.unsubscribe(channelKey(id));
        } catch {
          /* ignore on shutdown */
        }
      }
    },
  };
}

/** Standalone publish helper for callers that don't carry the bus reference. */
export async function publishProjectEvent(pubClient: Redis, projectId: string, event: ProjectEvent): Promise<void> {
  const envelope: ProjectEventEnvelope = { ...event, ts: new Date().toISOString() };
  try {
    await pubClient.publish(channelKey(projectId), JSON.stringify(envelope));
  } catch (err) {
    log.error("publish project event failed", { project_id: projectId, error: String(err) });
  }
}
