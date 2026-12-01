import { validatePushEndpointUrl } from "@/security/egress-policy.ts";
import { ExternalServiceError } from "@/shared/index.ts";
import type { WebPushConfig } from "./web-push-config.ts";
import {
  buildPushTopic,
  createVapidAuthorization,
  encryptWebPushPayload,
  hashPushEndpoint,
} from "./web-push-crypto.ts";
import type {
  DeliveryExecutionResult,
  PushDeliveryEvent,
  PushSubscriptionSnapshot,
  WebPushDeliveryStore,
  WebPushTransportResult,
} from "./web-push-delivery-store.ts";

export const WEB_PUSH_FETCH_TIMEOUT_MS = 10_000;
export const WEB_PUSH_TTL_SECONDS = 3600;
export const WEB_PUSH_URGENCY = "normal";

interface WebPushSenderDependencies {
  config: WebPushConfig;
  store: WebPushDeliveryStore;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  nowSeconds?: () => number;
  fetchTimeoutMs?: number;
}

export interface SendWebPushInput {
  taskId: string;
  event: PushDeliveryEvent;
  transitionKey: string;
  subscription: PushSubscriptionSnapshot;
  payload: string;
}

export interface WebPushSender {
  send(input: SendWebPushInput): Promise<{ outcome: "sent" | "suppressed_rate" | "duplicate"; statusCode?: number }>;
}

export function createWebPushSender(deps: WebPushSenderDependencies): WebPushSender {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => new Date());
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? WEB_PUSH_FETCH_TIMEOUT_MS;

  async function send(input: SendWebPushInput) {
    if (!deps.config.enabled || !deps.config.publicKey || !deps.config.privateKey) {
      throw new ExternalServiceError("web-push", "Web Push delivery is disabled");
    }
    if (!validatePushEndpointUrl(input.subscription.endpoint).ok) {
      throw new ExternalServiceError("web-push", "Web Push subscription endpoint is not allowed");
    }

    // All capability/key/payload validation and crypto happen before Tx1, so a
    // malformed subscription can never consume a reservation or make a fetch.
    const [encryption, vapid, endpointHash, topic] = await Promise.all([
      encryptWebPushPayload({
        payload: input.payload,
        uaPublicKey: input.subscription.p256dh,
        authSecret: input.subscription.auth,
      }),
      createVapidAuthorization({
        endpoint: input.subscription.endpoint,
        publicKey: deps.config.publicKey,
        privateKey: deps.config.privateKey.value(),
        nowSeconds: nowSeconds(),
      }),
      hashPushEndpoint(input.subscription.endpoint),
      buildPushTopic(input.taskId),
    ]);
    const reserved = await deps.store.reserveAttempt({
      userId: input.subscription.userId,
      taskId: input.taskId,
      event: input.event,
      transitionKey: input.transitionKey,
      endpointHash,
      subscription: input.subscription,
      now: now(),
    });
    if (reserved.kind === "duplicate") return { outcome: "duplicate" as const };
    if (reserved.kind === "subscription_changed") {
      throw new ExternalServiceError("web-push", "Web Push delivery failed (subscription_changed)");
    }

    const result = await deps.store.executeReservedAttempt(reserved.reservation, async () => {
      // Stored capabilities are revalidated under the Tx2 subscription lock,
      // immediately before the one outbound request.
      if (!validatePushEndpointUrl(input.subscription.endpoint).ok) {
        return { kind: "network", category: "network_error" };
      }
      return fetchOnce({
        fetchImpl,
        endpoint: input.subscription.endpoint,
        body: encryption.body,
        authorization: vapid.header,
        topic,
        timeoutMs: fetchTimeoutMs,
      });
    });
    if (result.outcome === "sent") return { outcome: "sent" as const, statusCode: result.statusCode ?? undefined };
    throw deliveryError(result);
  }

  return { send };
}

async function fetchOnce(input: {
  fetchImpl: typeof fetch;
  endpoint: string;
  body: Uint8Array;
  authorization: string;
  topic: string;
  timeoutMs: number;
}): Promise<WebPushTransportResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await input.fetchImpl(input.endpoint, {
      method: "POST",
      redirect: "manual",
      signal: controller.signal,
      headers: {
        Authorization: input.authorization,
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(WEB_PUSH_TTL_SECONDS),
        Urgency: WEB_PUSH_URGENCY,
        Topic: input.topic,
      },
      body: new Uint8Array(input.body).buffer,
    });
    const status = response.status;
    await response.body?.cancel().catch(() => {});
    return { kind: "http", status };
  } catch {
    return { kind: "network", category: controller.signal.aborted ? "timeout" : "network_error" };
  } finally {
    clearTimeout(timeout);
  }
}

function deliveryError(result: DeliveryExecutionResult): ExternalServiceError {
  const category = result.outcome === "expired" ? "expired" : (result.errorCategory ?? "failed");
  return new ExternalServiceError("web-push", `Web Push delivery failed (${category})`);
}
