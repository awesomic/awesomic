import * as v from "valibot";
import { ApiError, request } from "./client";

/** Where a keychain entry applies. Precedence when names collide: project > user > team. */
export type KeychainScopeType = "project" | "user" | "team";

/**
 * Metadata for one saved key. The value itself never comes back from the API;
 * `maskedTail` is the last 4 characters of values that are 16+ characters long.
 */
export interface KeychainEntry {
  id: string;
  scopeType: KeychainScopeType;
  scopeId: string;
  name: string;
  maskedTail: string | null;
  description: string | null;
  sealed: boolean;
  sealedHost: string | null;
  /** Header name only (`authorization` means `Authorization: Bearer <value>`). */
  sealedHeader: string | null;
  updatedBy: string | null;
  updatedByName: string | null;
  createdAt: string;
  updatedAt: string;
}

const KeychainEntrySchema = v.object({
  id: v.string(),
  scopeType: v.picklist(["project", "user", "team"]),
  scopeId: v.string(),
  name: v.string(),
  maskedTail: v.nullable(v.string()),
  description: v.nullable(v.string()),
  sealed: v.boolean(),
  sealedHost: v.nullable(v.string()),
  sealedHeader: v.nullable(v.string()),
  updatedBy: v.nullable(v.string()),
  updatedByName: v.optional(v.nullable(v.string()), null),
  createdAt: v.string(),
  updatedAt: v.string(),
});

const KeychainListSchema = v.object({ entries: v.array(KeychainEntrySchema) });
const KeychainPutSchema = v.object({ entry: KeychainEntrySchema });

export interface KeychainEntryInput {
  value: string;
  description?: string | null;
  sealed?: boolean;
  sealedHost?: string | null;
  sealedHeader?: string | null;
}

/** 400 codes the keychain write route returns; anything else is shown as a generic failure. */
export type KeychainErrorCode =
  | "invalid_name"
  | "reserved_name"
  | "engine_reserved_name"
  | "value_too_short"
  | "value_too_long"
  | "sealed_requires_shared_scope"
  | "invalid_sealed_host"
  | "invalid_sealed_header"
  | "sealed_limit_reached";

const KEYCHAIN_ERROR_CODES: readonly KeychainErrorCode[] = [
  "invalid_name",
  "reserved_name",
  "engine_reserved_name",
  "value_too_short",
  "value_too_long",
  "sealed_requires_shared_scope",
  "invalid_sealed_host",
  "invalid_sealed_header",
  "sealed_limit_reached",
];

export interface KeychainWriteError {
  /** `forbidden` covers a 403/404 on a scope the caller cannot write (team keys for non-admins). */
  code: KeychainErrorCode | "forbidden" | "unknown";
  suggestedName: string | null;
}

/** Reads the error body once, at the API boundary. Error bodies keep their snake_case keys. */
export function keychainWriteError(error: unknown): KeychainWriteError {
  if (!(error instanceof ApiError)) return { code: "unknown", suggestedName: null };
  if (error.status === 403 || error.status === 404) return { code: "forbidden", suggestedName: null };
  const body = error.body && typeof error.body === "object" ? (error.body as Record<string, unknown>) : {};
  const code = KEYCHAIN_ERROR_CODES.find((known) => known === body.code) ?? "unknown";
  const suggestedName = typeof body.suggested_name === "string" ? body.suggested_name : null;
  return { code, suggestedName: code === "engine_reserved_name" ? suggestedName : null };
}

export async function listKeychainEntries(scopeType: KeychainScopeType, scopeId: string): Promise<KeychainEntry[]> {
  const query = new URLSearchParams({ scope_type: scopeType, scope_id: scopeId });
  const result = await request<{ entries: KeychainEntry[] }>(`/keychain?${query}`, { schema: KeychainListSchema });
  return result.entries;
}

/** Creates or replaces the entry; the response `{ entry }` is the saved entry's metadata (never the value). */
export async function putKeychainEntry(
  scopeType: KeychainScopeType,
  scopeId: string,
  name: string,
  input: KeychainEntryInput,
): Promise<KeychainEntry> {
  const path = `/keychain/${scopeType}/${encodeURIComponent(scopeId)}/${encodeURIComponent(name)}`;
  const result = await request<{ entry: KeychainEntry }>(path, {
    method: "PUT",
    body: { ...input },
    retry: false,
    schema: KeychainPutSchema,
  });
  return result.entry;
}

export async function deleteKeychainEntry(id: string): Promise<void> {
  await request<unknown>(`/keychain/${encodeURIComponent(id)}`, { method: "DELETE", retry: false });
}
