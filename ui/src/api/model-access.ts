import * as v from "valibot";
import { ApiError, request } from "./client";

/**
 * `GET /model-access`: whether any model can run for the signed-in person, and — for a
 * platform admin only — which models run, which server keys are set and which personal
 * plans this Studio can connect. Keys never come back: only a masked tail.
 */
const MODEL_ACCESS_PATH = "/model-access";

export const SERVER_KEY_PROVIDERS = ["anthropic", "openai", "openrouter"] as const;
export type ServerKeyProvider = (typeof SERVER_KEY_PROVIDERS)[number];

/** The closed error codes `PUT /model-access/keys/:provider` answers with. */
export const MODEL_KEY_ERROR_CODES = [
  "MODEL_KEY_INVALID",
  "MODEL_KEY_FORMAT",
  "MODEL_KEY_CHECK_UNAVAILABLE",
  "MODEL_KEYS_NEED_ENV",
] as const;
export type ModelKeyErrorCode = (typeof MODEL_KEY_ERROR_CODES)[number];

const ServerKeySchema = v.object({
  provider: v.picklist(SERVER_KEY_PROVIDERS),
  configured: v.boolean(),
  source: v.nullable(v.picklist(["env", "stored"])),
  maskedTail: v.nullable(v.string()),
  updatedAt: v.nullable(v.string()),
});

const ModelAccessModelSchema = v.object({
  id: v.string(),
  provider: v.picklist(["claude", "codex", "opencode", "cursor"]),
  runnable: v.boolean(),
});

const ModelAccessSchema = v.object({
  status: v.picklist(["ready", "none"]),
  canManage: v.boolean(),
  models: v.optional(v.array(ModelAccessModelSchema)),
  keys: v.optional(v.array(ServerKeySchema)),
  subscriptions: v.optional(v.object({ claude: v.boolean(), codex: v.boolean() })),
});

export type ServerKey = v.InferOutput<typeof ServerKeySchema>;
export type ModelAccessModel = v.InferOutput<typeof ModelAccessModelSchema>;
export type ModelAccess = v.InferOutput<typeof ModelAccessSchema>;

/** `projectId`: judge readiness in the project the person is about to send into (its runtime counts). */
export function getModelAccess(projectId: string | null = null): Promise<ModelAccess> {
  const path = projectId ? `${MODEL_ACCESS_PATH}?project_id=${encodeURIComponent(projectId)}` : MODEL_ACCESS_PATH;
  return request(path, { schema: ModelAccessSchema, retry: false });
}

/** Saves a server key after one check with the provider; the key itself never comes back. */
export function saveServerProviderKey(provider: ServerKeyProvider, key: string): Promise<ServerKey> {
  return request(`${MODEL_ACCESS_PATH}/keys/${provider}`, {
    method: "PUT",
    body: { key },
    schema: ServerKeySchema,
    retry: false,
  });
}

/** Removes the stored key; a key set on the server's environment still answers `configured`. */
export function removeServerProviderKey(provider: ServerKeyProvider): Promise<ServerKey> {
  return request(`${MODEL_ACCESS_PATH}/keys/${provider}`, { method: "DELETE", schema: ServerKeySchema, retry: false });
}

export function modelKeyErrorCode(error: unknown): ModelKeyErrorCode | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return null;
  const parsed = v.safeParse(v.picklist(MODEL_KEY_ERROR_CODES), (error.body as { code?: unknown }).code);
  return parsed.success ? parsed.output : null;
}

export const SERVER_KEY_LABELS: Record<ServerKeyProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openrouter: "OpenRouter",
};

/** One supportive line per refusal, each with its own way forward. */
export function modelKeyErrorCopy(code: ModelKeyErrorCode | null, provider: ServerKeyProvider): string {
  const label = SERVER_KEY_LABELS[provider];
  if (code === "MODEL_KEY_INVALID") return `${label} didn't accept that key. Copy it again and paste the whole thing.`;
  if (code === "MODEL_KEY_FORMAT") return `That doesn't look like an ${label} key. Check you copied the full key.`;
  if (code === "MODEL_KEY_CHECK_UNAVAILABLE") return `We couldn't reach ${label} to check it. Try again in a moment.`;
  if (code === "MODEL_KEYS_NEED_ENV")
    return "This Studio runs several workers, so keys are set on the server for all of them.";
  return "That didn't save. Try again in a moment.";
}
