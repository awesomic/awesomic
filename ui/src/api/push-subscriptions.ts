import * as v from "valibot";
import { request } from "./client";

const pushConfigSchema = v.union([
  v.strictObject({ enabled: v.literal(true), applicationServerKey: v.string() }),
  v.strictObject({ enabled: v.literal(false), applicationServerKey: v.null() }),
]);

export interface PushSubscriptionPayload {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
  hidePreview: boolean;
}

export async function getPushConfig(): Promise<{ enabled: boolean; applicationServerKey: string | null }> {
  return request("/push-config", { schema: pushConfigSchema, retry: false });
}

export async function savePushSubscription(payload: PushSubscriptionPayload): Promise<void> {
  await request("/push-subscriptions", {
    method: "POST",
    body: payload as unknown as Record<string, unknown>,
    retry: false,
  });
}

export async function deletePushSubscription(endpoint: string): Promise<void> {
  await request("/push-subscriptions", { method: "DELETE", body: { endpoint }, retry: false });
}
