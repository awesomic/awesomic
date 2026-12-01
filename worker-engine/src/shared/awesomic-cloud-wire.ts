/**
 * Wire contract between a self-hosted Studio and Awesomic Production (Awesomic Cloud v0).
 *
 * Production (EE `ee/awesomic-cloud`) serves these bodies; the open-source client (core
 * `awesomic-cloud/`) sends and reads them. Both editions compile against this file, so the
 * snake_case field names and closed enums here are the contract. Every parser returns `null`
 * for a body it does not accept: wrong shape, unknown enum member, or broken invariant.
 * Unknown extra fields are ignored so Production can add fields without breaking old instances.
 * Canned answers for tests: `__tests__/awesomic-cloud-stub.ts`.
 */
import { isValidUUID } from "./validation.ts";

/** Every instance call to Production (Connect, register, heartbeat, content, gateway) carries it. */
export const AWESOMIC_INSTANCE_HEADER = "X-Awesomic-Instance";

export const AWESOMIC_REGISTER_PATH = "/api/instances/register";
export const AWESOMIC_HEARTBEAT_PATH = "/api/instances/heartbeat";

/** The instance id travels in `X-Awesomic-Instance`; a header that is not one UUID is refused. */
export function parseAwesomicInstanceHeader(value: string | null): string | null {
  return value !== null && isValidUUID(value) ? value.toLowerCase() : null;
}

class WireRejected extends Error {}

function fail(): never {
  throw new WireRejected();
}

type WireRecord = Readonly<Record<string, unknown>>;

function wireRecord(value: unknown): WireRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as WireRecord) : fail();
}

function wireString(value: unknown): string {
  return typeof value === "string" && value !== "" ? value : fail();
}

function wireNullableString(value: unknown): string | null {
  return value === null ? null : wireString(value);
}

function wireUuid(value: unknown): string {
  const id = wireString(value);
  return isValidUUID(id) ? id.toLowerCase() : fail();
}

function wireCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail();
}

/** ISO 8601 date-time with a zone, as `Date#toISOString` and Postgres JSON write it. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function wireTimestamp(value: unknown): string {
  const text = wireString(value);
  return ISO_TIMESTAMP.test(text) && !Number.isNaN(Date.parse(text)) ? text : fail();
}

function wireEnum<const T extends readonly string[]>(members: T, value: unknown): T[number] {
  return members.find((member) => member === value) ?? fail();
}

function wireArray<T>(value: unknown, item: (entry: unknown) => T): T[] {
  return Array.isArray(value) ? value.map(item) : fail();
}

/** Runs a field reader over untrusted JSON; any rejection becomes `null`. */
function parseWire<T>(raw: unknown, read: (body: WireRecord) => T): T | null {
  try {
    return read(wireRecord(raw));
  } catch (error) {
    if (error instanceof WireRejected) return null;
    throw error;
  }
}

/** `POST /api/instances/register` body. The instance id rides in the header, never here. */
export interface AwesomicRegisterRequest {
  /** The instance's `PUBLIC_APP_URL` origin. */
  readonly origin: string;
  readonly version: string;
}

export interface AwesomicRegisterResponse {
  readonly instance_id: string;
  /** The team the connecting admin picked at Connect. */
  readonly team_id: string;
  readonly registered_at: string;
}

/** `POST /api/instances/heartbeat` body: the version and counts only, never names or content. */
export interface AwesomicHeartbeatRequest {
  readonly version: string;
  readonly active_users: number;
  readonly turns_7d: number;
}

export interface AwesomicHeartbeatResponse {
  readonly instance_id: string;
  readonly last_seen_at: string;
}

export function parseAwesomicRegisterRequest(raw: unknown): AwesomicRegisterRequest | null {
  return parseWire(raw, (body) => {
    const origin = wireString(body.origin);
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return fail();
    }
    if (url.origin !== origin || (url.protocol !== "https:" && url.protocol !== "http:")) fail();
    return { origin, version: wireString(body.version) };
  });
}

export function parseAwesomicRegisterResponse(raw: unknown): AwesomicRegisterResponse | null {
  return parseWire(raw, (body) => ({
    instance_id: wireUuid(body.instance_id),
    team_id: wireUuid(body.team_id),
    registered_at: wireTimestamp(body.registered_at),
  }));
}

export function parseAwesomicHeartbeatRequest(raw: unknown): AwesomicHeartbeatRequest | null {
  return parseWire(raw, (body) => ({
    version: wireString(body.version),
    active_users: wireCount(body.active_users),
    turns_7d: wireCount(body.turns_7d),
  }));
}

export function parseAwesomicHeartbeatResponse(raw: unknown): AwesomicHeartbeatResponse | null {
  return parseWire(raw, (body) => ({
    instance_id: wireUuid(body.instance_id),
    last_seen_at: wireTimestamp(body.last_seen_at),
  }));
}

/**
 * Error body Production itself writes on a non-2xx answer from the instance endpoints and the
 * gateway (`/gateway/{anthropic,openai,openrouter}/*`): `{error: {code, message}}`. Each code has
 * exactly one status. An error the gateway relays from the upstream provider keeps the provider's
 * own body, so `null` from the parser means "not a Production error body" (upstream or foreign).
 */
export const AWESOMIC_CLOUD_ERROR_STATUS = {
  /** A register/heartbeat body the parsers refuse, or a `since` cursor Production did not issue. */
  INVALID_REQUEST: 400,
  /** No token, a revoked token, or a token without the scope this endpoint needs. */
  TOKEN_INVALID: 401,
  /** Production's own admission path refused the team's Awesomic credits. */
  CREDITS_REFUSED: 402,
  /** The gateway does not forward this provider path. */
  ENDPOINT_NOT_ALLOWED: 403,
  /** Unknown content kind, or a trend id or file path that is not (or no longer) published. */
  NOT_FOUND: 404,
  /** Production cannot serve the call right now; the instance keeps its cache and retries later. */
  UNAVAILABLE: 503,
} as const;

export type AwesomicCloudErrorCode = keyof typeof AWESOMIC_CLOUD_ERROR_STATUS;
export const AWESOMIC_CLOUD_ERROR_CODES = Object.keys(AWESOMIC_CLOUD_ERROR_STATUS) as AwesomicCloudErrorCode[];

export interface AwesomicCloudErrorBody {
  readonly error: { readonly code: AwesomicCloudErrorCode; readonly message: string };
}

/** Accepts the body only when its code is known and belongs to the response status. */
export function parseAwesomicCloudError(status: number, raw: unknown): AwesomicCloudErrorBody | null {
  return parseWire(raw, (body) => {
    const error = wireRecord(body.error);
    const code = wireEnum(AWESOMIC_CLOUD_ERROR_CODES, error.code);
    if (AWESOMIC_CLOUD_ERROR_STATUS[code] !== status) fail();
    return { error: { code, message: wireString(error.message) } };
  });
}

/** Content kinds Production serves to a connected instance; each has its own item parser. */
export const AWESOMIC_CONTENT_KINDS = ["skills", "apps", "trends"] as const;
export type AwesomicContentKind = (typeof AWESOMIC_CONTENT_KINDS)[number];

/** `GET /api/content/<kind>?since=<cursor>`; no `since` = every item. */
export function awesomicContentPath(kind: AwesomicContentKind): string {
  return `/api/content/${kind}`;
}

/** `GET /api/content/trends/<id>/files` lists a trend's files; `/files/<path>` serves one. */
export function awesomicTrendFilesPath(trendId: string, path?: string): string {
  const base = `/api/content/trends/${encodeURIComponent(trendId)}/files`;
  return path === undefined ? base : `${base}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function parseAwesomicContentKind(value: unknown): AwesomicContentKind | null {
  return AWESOMIC_CONTENT_KINDS.find((kind) => kind === value) ?? null;
}

/** Slug rule of the `skills.slug` and `mcp_servers.slug` columns. */
const CATALOG_SLUG = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

function wireSlug(value: unknown): string {
  const slug = wireString(value);
  return CATALOG_SLUG.test(slug) ? slug : fail();
}

function wireStrings(value: unknown): string[] {
  return wireArray(value, wireString);
}

/**
 * One craft skill handbook: its catalog row fields plus every file. Paths are relative and
 * checked again by the instance with the manual-skill path rules before anything is written.
 */
export interface AwesomicSkillItem {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly long_description: string | null;
  readonly category: string;
  readonly tags: readonly string[];
  readonly license: string | null;
  readonly version_label: string;
  readonly content_digest: string;
  /** Always holds `SKILL.md`. */
  readonly files: readonly { readonly path: string; readonly content: string }[];
}

/** Catalog app visibilities Production serves; `private`/`team`/`community` rows are never served. */
export const AWESOMIC_APP_VISIBILITIES = ["public", "hidden"] as const;
/** Catalog source kinds; `team_private` (custom apps) never leaves its instance. */
export const AWESOMIC_APP_SOURCE_KINDS = ["system", "verified_remote", "verified_proxy", "external_registry"] as const;
export const AWESOMIC_APP_TRANSPORT_KINDS = [
  "stdio",
  "streamable_http",
  "sse_legacy",
  "somic_gateway",
  "workspace_local",
] as const;
export const AWESOMIC_APP_RISK_LEVELS = ["low", "medium", "high", "critical"] as const;

/**
 * One catalog app: the allowlisted `mcp_servers` fields and its active version. Production serves
 * only versions whose `validation_status` is `passed`, so the instance stores the version as
 * `passed` (the core install and health checks require it).
 */
export interface AwesomicAppItem {
  readonly slug: string;
  readonly display_name: string;
  readonly description: string;
  readonly category: string;
  readonly tags: readonly string[];
  readonly source_url: string | null;
  readonly visibility: (typeof AWESOMIC_APP_VISIBILITIES)[number];
  readonly source_kind: (typeof AWESOMIC_APP_SOURCE_KINDS)[number];
  readonly version: {
    readonly version_label: string;
    readonly protocol_version: string;
    readonly transport_kind: (typeof AWESOMIC_APP_TRANSPORT_KINDS)[number];
    readonly endpoint_url: string | null;
    readonly launch_config: WireRecord;
    readonly settings_schema: WireRecord;
    readonly secret_schema: WireRecord;
    readonly tool_manifest: readonly unknown[];
    /** Auth mode, OAuth URLs, install guide and `allow_manifest_superset`; core reads it at runtime. */
    readonly registry_metadata: WireRecord;
    readonly content_digest: string;
    readonly risk_level: (typeof AWESOMIC_APP_RISK_LEVELS)[number];
  };
}

export const AWESOMIC_TREND_ACCESS_TYPES = ["free", "premium"] as const;
export const AWESOMIC_TREND_ASSET_KINDS = ["image", "video"] as const;

/**
 * One published trend: the public `gallery_items` fields (never submitter email or review data).
 * `*_path` values are file paths served by `awesomicTrendFilesPath(id, path)`.
 */
export interface AwesomicTrendItem {
  readonly id: string;
  readonly title: string;
  /** A `gallery_categories` slug; categories are data, not a closed list. */
  readonly category: string;
  readonly access_type: (typeof AWESOMIC_TREND_ACCESS_TYPES)[number];
  readonly sort_order: number;
  readonly prompt: string | null;
  readonly tags: readonly string[];
  readonly models: readonly string[];
  /** Raw `gallery_items.metadata`; the instance reads it with `readGalleryMetadataJsonb`. */
  readonly metadata: WireRecord | null;
  readonly like_count: number;
  readonly copy_count: number;
  readonly author: { readonly id: string; readonly display_name: string; readonly avatar_url: string | null } | null;
  readonly cover_poster_path: string | null;
  readonly cover_video_path: string | null;
  readonly asset: { readonly path: string; readonly kind: (typeof AWESOMIC_TREND_ASSET_KINDS)[number] } | null;
  readonly motion_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface AwesomicContentItems {
  readonly skills: AwesomicSkillItem;
  readonly apps: AwesomicAppItem;
  readonly trends: AwesomicTrendItem;
}

/**
 * One page of `GET /api/content/<kind>`: `ids` names every current item (an item missing from it
 * is removed), `items` holds the ones changed since the request's cursor, and `cursor` is sent as
 * `since` next time.
 */
export interface AwesomicContentPage<K extends AwesomicContentKind = AwesomicContentKind> {
  readonly kind: K;
  readonly cursor: string;
  readonly ids: readonly string[];
  readonly items: readonly AwesomicContentItems[K][];
}

function readSkillItem(raw: unknown): AwesomicSkillItem {
  const item = wireRecord(raw);
  const files = wireArray(item.files, (entry) => {
    const file = wireRecord(entry);
    return { path: wireString(file.path), content: typeof file.content === "string" ? file.content : fail() };
  });
  if (!files.some((file) => file.path === "SKILL.md")) fail();
  return {
    slug: wireSlug(item.slug),
    name: wireString(item.name),
    description: wireString(item.description),
    long_description: wireNullableString(item.long_description),
    category: wireString(item.category),
    tags: wireStrings(item.tags),
    license: wireNullableString(item.license),
    version_label: wireString(item.version_label),
    content_digest: wireString(item.content_digest),
    files,
  };
}

function readAppItem(raw: unknown): AwesomicAppItem {
  const item = wireRecord(raw);
  const version = wireRecord(item.version);
  return {
    slug: wireSlug(item.slug),
    display_name: wireString(item.display_name),
    description: wireString(item.description),
    category: wireString(item.category),
    tags: wireStrings(item.tags),
    source_url: wireNullableString(item.source_url),
    visibility: wireEnum(AWESOMIC_APP_VISIBILITIES, item.visibility),
    source_kind: wireEnum(AWESOMIC_APP_SOURCE_KINDS, item.source_kind),
    version: {
      version_label: wireString(version.version_label),
      protocol_version: wireString(version.protocol_version),
      transport_kind: wireEnum(AWESOMIC_APP_TRANSPORT_KINDS, version.transport_kind),
      endpoint_url: wireNullableString(version.endpoint_url),
      launch_config: wireRecord(version.launch_config),
      settings_schema: wireRecord(version.settings_schema),
      secret_schema: wireRecord(version.secret_schema),
      tool_manifest: wireArray(version.tool_manifest, (entry) => entry),
      registry_metadata: wireRecord(version.registry_metadata),
      content_digest: wireString(version.content_digest),
      risk_level: wireEnum(AWESOMIC_APP_RISK_LEVELS, version.risk_level),
    },
  };
}

function readTrendItem(raw: unknown): AwesomicTrendItem {
  const item = wireRecord(raw);
  const author = item.author === null ? null : wireRecord(item.author);
  const asset = item.asset === null ? null : wireRecord(item.asset);
  const sortOrder = item.sort_order;
  return {
    id: wireUuid(item.id),
    title: wireString(item.title),
    category: wireString(item.category),
    access_type: wireEnum(AWESOMIC_TREND_ACCESS_TYPES, item.access_type),
    sort_order: typeof sortOrder === "number" && Number.isSafeInteger(sortOrder) ? sortOrder : fail(),
    prompt: wireNullableString(item.prompt),
    tags: wireStrings(item.tags),
    models: wireStrings(item.models),
    metadata: item.metadata === null ? null : wireRecord(item.metadata),
    like_count: wireCount(item.like_count),
    copy_count: wireCount(item.copy_count),
    author: author && {
      id: wireUuid(author.id),
      display_name: wireString(author.display_name),
      avatar_url: wireNullableString(author.avatar_url),
    },
    cover_poster_path: wireNullableString(item.cover_poster_path),
    cover_video_path: wireNullableString(item.cover_video_path),
    asset: asset && { path: wireString(asset.path), kind: wireEnum(AWESOMIC_TREND_ASSET_KINDS, asset.kind) },
    motion_path: wireNullableString(item.motion_path),
    created_at: wireTimestamp(item.created_at),
    updated_at: wireTimestamp(item.updated_at),
  };
}

const CONTENT_ITEM_READERS: {
  readonly [K in AwesomicContentKind]: (raw: unknown) => AwesomicContentItems[K];
} = { skills: readSkillItem, apps: readAppItem, trends: readTrendItem };

function contentItemKey(kind: AwesomicContentKind, item: AwesomicContentItems[AwesomicContentKind]): string {
  return kind === "trends" ? (item as AwesomicTrendItem).id : (item as AwesomicSkillItem | AwesomicAppItem).slug;
}

/** An id in `ids` has the item key's shape: a UUID (lower-cased) for trends, a slug otherwise. */
function contentId(kind: AwesomicContentKind): (value: unknown) => string {
  return kind === "trends" ? wireUuid : wireSlug;
}

/**
 * Accepts a page only for the kind that was requested, with unique per-kind `ids`, and with every item
 * (keyed by slug, or by id for trends) listed in `ids` exactly once.
 */
export function parseAwesomicContentPage<K extends AwesomicContentKind>(
  kind: K,
  raw: unknown,
): AwesomicContentPage<K> | null {
  return parseWire(raw, (body) => {
    if (wireEnum(AWESOMIC_CONTENT_KINDS, body.kind) !== kind) fail();
    const ids = wireArray(body.ids, contentId(kind));
    const items = wireArray(body.items, CONTENT_ITEM_READERS[kind]) as AwesomicContentItems[K][];
    const known = new Set(ids);
    const keys = new Set(items.map((item) => contentItemKey(kind, item)));
    if (known.size !== ids.length || keys.size !== items.length) fail();
    for (const key of keys) if (!known.has(key)) fail();
    return { kind, cursor: wireString(body.cursor), ids, items };
  });
}

/** `GET /api/content/trends/<id>/files`: the same shape as the public `trends.files` answer. */
export interface AwesomicTrendFiles {
  readonly files: readonly { readonly path: string; readonly size: number }[];
  readonly truncated: boolean;
}

export function parseAwesomicTrendFiles(raw: unknown): AwesomicTrendFiles | null {
  return parseWire(raw, (body) => ({
    files: wireArray(body.files, (entry) => {
      const file = wireRecord(entry);
      return { path: wireString(file.path), size: wireCount(file.size) };
    }),
    truncated: typeof body.truncated === "boolean" ? body.truncated : fail(),
  }));
}
