import * as v from "valibot";
import { request } from "./client";

/** This Studio's connection to Awesomic (open-source edition); `enabled: false` on Awesomic itself. */
const AWESOMIC_CONNECTION_PATH = "/awesomic/connection";

const ConnectionSchema = v.variant("enabled", [
  v.object({ enabled: v.literal(false) }),
  v.object({
    enabled: v.literal(true),
    awesomicUrl: v.string(),
    /** `pending`: the owner has not connected or skipped yet (the first-run step shows). */
    status: v.picklist(["pending", "connected", "disconnected"]),
    canManage: v.boolean(),
    stepRequired: v.boolean(),
    teamId: v.nullable(v.string()),
    connectedBy: v.nullable(v.object({ name: v.nullable(v.string()), email: v.string() })),
    connectedAt: v.nullable(v.string()),
    lastContentSyncAt: v.nullable(v.string()),
  }),
]);

export type AwesomicConnection = v.InferOutput<typeof ConnectionSchema>;
export type EnabledAwesomicConnection = Extract<AwesomicConnection, { enabled: true }>;

/** Why Connect cannot start: Awesomic unreachable, or this Studio's own URL can't receive the redirect. */
const PreflightSchema = v.variant("ok", [
  v.object({ ok: v.literal(true), authorizeUrl: v.optional(v.string()) }),
  v.object({ ok: v.literal(false), reason: v.picklist(["unreachable", "own_url", "encryption_not_configured"]) }),
]);

export type AwesomicPreflight = v.InferOutput<typeof PreflightSchema>;

export function getAwesomicConnection(): Promise<AwesomicConnection> {
  return request(AWESOMIC_CONNECTION_PATH, { schema: ConnectionSchema });
}

export function preflightAwesomic(): Promise<AwesomicPreflight> {
  return request("/awesomic/connect/preflight", { schema: PreflightSchema, retry: false });
}

/** Runs the pre-flight again and, when it passes, returns Awesomic's consent URL. */
export function startAwesomicConnect(returnTo: string): Promise<AwesomicPreflight> {
  return request("/awesomic/connect/start", {
    method: "POST",
    body: { return_to: returnTo },
    schema: PreflightSchema,
    retry: false,
  });
}

export function skipAwesomicConnect(): Promise<AwesomicConnection> {
  return request("/awesomic/connect/skip", { method: "POST", schema: ConnectionSchema });
}

export function disconnectAwesomic(): Promise<AwesomicConnection> {
  return request(AWESOMIC_CONNECTION_PATH, { method: "DELETE", schema: ConnectionSchema });
}

/** The release this Studio runs, from `GET /health` (`version`). */
export async function getStudioVersion(): Promise<string> {
  const health = await request<{ version: string }>("/health", {
    schema: v.object({ version: v.string() }),
    retry: false,
  });
  return health.version;
}
