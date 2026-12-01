/**
 * Session-scoped app dev server API.
 *
 * Backend wire format is snake_case; request() converts to camelCase here.
 */

import * as v from "valibot";
import { request } from "./client";

export const AgentDevServerStateSchema = v.picklist(["stopped", "running", "exited"]);
export const AgentDevServerPublicStateSchema = v.picklist(["unallocated", "offline", "live", "conflict", "retired"]);
export type AgentDevServerPublicState = v.InferOutput<typeof AgentDevServerPublicStateSchema>;
export type AgentDevServerState = v.InferOutput<typeof AgentDevServerStateSchema>;

const AgentDevServerConfigSchema = v.object({
  installCommand: v.nullable(v.string()),
  setupCommands: v.array(
    v.object({
      name: v.string(),
      command: v.string(),
    }),
  ),
  devCommand: v.string(),
  services: v.array(
    v.object({
      name: v.string(),
      startCommand: v.string(),
      readyCommand: v.nullable(v.string()),
      stopCommand: v.nullable(v.string()),
    }),
  ),
  verifyCommands: v.array(
    v.object({
      name: v.string(),
      command: v.string(),
    }),
  ),
  port: v.number(),
  host: v.string(),
  healthPath: v.string(),
  previewPath: v.string(),
  url: v.string(),
});
export type AgentDevServerConfig = v.InferOutput<typeof AgentDevServerConfigSchema>;

const AgentDevServerLogLineSchema = v.object({
  stream: v.picklist(["stdout", "stderr", "system"]),
  text: v.string(),
  ts: v.string(),
});
export type AgentDevServerLogLine = v.InferOutput<typeof AgentDevServerLogLineSchema>;

const AgentDevServerPhaseResultSchema = v.object({
  kind: v.picklist(["service", "install", "setup", "app", "health", "verify"]),
  name: v.string(),
  state: v.picklist(["running", "passed", "failed"]),
  startedAt: v.string(),
  finishedAt: v.nullable(v.string()),
  exitCode: v.nullable(v.number()),
});
export type AgentDevServerPhaseResult = v.InferOutput<typeof AgentDevServerPhaseResultSchema>;

export const AgentDevServerStatusSchema = v.object({
  sessionId: v.string(),
  state: AgentDevServerStateSchema,
  config: AgentDevServerConfigSchema,
  command: v.string(),
  installCommand: v.nullable(v.string()),
  devServerProcessId: v.nullable(v.string()),
  phaseResults: v.array(AgentDevServerPhaseResultSchema),
  cwdPath: v.string(),
  url: v.string(),
  // App's public domain URL (free subdomain / custom domain) while running.
  // nullish: an older worker omits the key — must not fail the whole status.
  publicUrl: v.nullish(v.string()),
  publicState: v.nullish(AgentDevServerPublicStateSchema),
  // Present only for a read-only Vercel status observation.
  snapshotStorageMonthlyUsd: v.nullish(v.nullable(v.number())),
  startedAt: v.nullable(v.string()),
  exitedAt: v.nullable(v.string()),
  exitCode: v.nullable(v.number()),
  signalCode: v.nullable(v.string()),
  logs: v.array(AgentDevServerLogLineSchema),
});
export type AgentDevServerStatus = v.InferOutput<typeof AgentDevServerStatusSchema>;

const AgentDevServerResponseSchema = v.object({
  devServer: AgentDevServerStatusSchema,
  // Present when a start ran but an install/setup/app phase failed: the backend
  // answers 200 + flag (a 5xx would be auto-retried by request(), re-running
  // the failed install) with the retained status carrying the phase logs.
  startFailed: v.nullish(v.boolean()),
  error: v.nullish(v.string()),
});

export interface AgentDevServerStartResult {
  devServer: AgentDevServerStatus;
  startFailed: boolean;
  error: string | null;
}

export interface AgentDevServerConfigPatch {
  devCommand?: string;
  /** String sets the install command; null disables the install step. */
  installCommand?: string | null;
}

type DevServerRequestSuffix = "" | "/start" | "/stop" | "/config";

/** Exported for the focused test pinning lifecycle ownership at the API boundary. */
export function devServerRequestOptions(
  suffix: DevServerRequestSuffix,
  method: "GET" | "POST" | "PUT",
): { retry?: false; timeout?: number } {
  return {
    // Lifecycle/config mutations own their recovery under the task lock. A
    // generic network retry can otherwise dispatch the same Start/Stop twice
    // after the browser times out while the first server operation continues.
    ...(method === "GET" ? {} : { retry: false as const }),
    // Start/Stop are already bounded by the worker's phase/start settlement
    // contract. `0` disables the generic 30s browser deadline so the producer,
    // not a guessed client threshold, decides whether the app is running or
    // returns its exact actionable failure (issue #2180).
    ...(suffix === "/start" || suffix === "/stop" ? { timeout: 0 } : {}),
  };
}

async function devServerRequest(
  sessionId: string,
  suffix: DevServerRequestSuffix = "",
  method: "GET" | "POST" | "PUT" = "GET",
  body?: Record<string, unknown>,
) {
  const res = await request<unknown>(`/agent/sessions/${encodeURIComponent(sessionId)}/dev-server${suffix}`, {
    method,
    ...devServerRequestOptions(suffix, method),
    ...(body === undefined ? {} : { body }),
  });
  const parsed = v.safeParse(AgentDevServerResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`agent dev server schema mismatch: ${parsed.issues.map((issue) => issue.message).join("; ")}`);
  }
  return parsed.output;
}

export function getAgentDevServerStatus(sessionId: string): Promise<AgentDevServerStatus> {
  return devServerRequest(sessionId).then((res) => res.devServer);
}

export async function startAgentDevServer(sessionId: string): Promise<AgentDevServerStartResult> {
  const res = await devServerRequest(sessionId, "/start", "POST");
  return { devServer: res.devServer, startFailed: res.startFailed === true, error: res.error ?? null };
}

export function stopAgentDevServer(sessionId: string): Promise<AgentDevServerStatus> {
  return devServerRequest(sessionId, "/stop", "POST").then((res) => res.devServer);
}

/** Persist a new run command; it applies on the next app start. */
export function updateAgentDevServerCommand(sessionId: string, devCommand: string): Promise<AgentDevServerStatus> {
  return updateAgentDevServerConfig(sessionId, { devCommand });
}

/** Persist run/install command edits; they apply on the next app start. */
export function updateAgentDevServerConfig(
  sessionId: string,
  patch: AgentDevServerConfigPatch,
): Promise<AgentDevServerStatus> {
  const body: Record<string, unknown> = {};
  if (patch.devCommand !== undefined) body.devCommand = patch.devCommand;
  if (patch.installCommand !== undefined) body.installCommand = patch.installCommand;
  return devServerRequest(sessionId, "/config", "PUT", body).then((res) => res.devServer);
}
