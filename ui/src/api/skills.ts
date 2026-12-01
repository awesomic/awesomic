import * as v from "valibot";
import { ApiError, request } from "./client";
import { TREND_COVER_ACCEPT, TREND_MOTION_ACCEPT, trendMediaValidationError } from "./gallery";

export type SkillSourceKind = "system" | "team" | "manual" | "github";
export type SkillVisibility = "private" | "team" | "public" | "community";
/**
 * What a user may set on their own skill or prompt. Public skills are
 * first-party only; the server refuses `public` and keeps rows already public.
 */
export type UserSkillVisibility = Extract<SkillVisibility, "private" | "team">;
export type SkillKind = "skill" | "prompt";

export interface SkillFile {
  path: string;
  content: string;
  size: number;
}

export interface Skill {
  id: string;
  slug: string;
  name: string;
  description: string;
  kind: SkillKind;
  longDescription: string;
  ownerTeamId: string | null;
  visibility: SkillVisibility;
  category: string;
  tags: readonly string[];
  sourceKind: SkillSourceKind;
  sourceUrl: string | null;
  scopeLabel: string;
  verified: boolean;
  likesCount: number;
  installsCount: number;
  runsCount: number;
  activeUsersCount: number;
  installed: boolean;
  likedByMe: boolean;
  createdBy: string | null;
  status: "active" | "draft" | "archived" | "quarantined";
  validationStatus: "system" | "team" | "unverified" | "pending" | "passed" | "failed";
  riskLevel: "low" | "medium" | "high";
  sourceCommitSha: string | null;
  files: readonly SkillFile[];
  createdAt: string;
  updatedAt: string;
  latestVersionId: string | null;
  latestVersionLabel?: string | null;
  /** Optional cover: a still, or a clip whose `coverPosterUrl` is its still frame. */
  coverUrl: string | null;
  coverPosterUrl: string | null;
}

export type SkillSortKey = "popular" | "most_used" | "recently_updated" | "new" | "created_by_me";
export type SkillSort = SkillSortKey;
export interface CreateSkillInput {
  name: string;
  description: string;
  longDescription?: string | null;
  content: string;
  kind?: SkillKind;
  files?: readonly { path: string; content: string }[];
  visibility: UserSkillVisibility;
  category?: string;
  tags?: readonly string[];
  projectId?: string | null;
}

/** An edit may keep a skill that is already public as public; the server refuses any other change to public. */
export type UpdateSkillInput = Omit<CreateSkillInput, "projectId" | "visibility"> & {
  visibility: UserSkillVisibility | "public";
};

const SkillSourceKindSchema = v.union([v.literal("system"), v.literal("manual"), v.literal("github")]);
const SkillVisibilitySchema = v.union([
  v.literal("private"),
  v.literal("team"),
  v.literal("public"),
  v.literal("community"),
]);
const SkillKindSchema = v.union([v.literal("skill"), v.literal("prompt")]);
const SkillStatusSchema = v.union([
  v.literal("draft"),
  v.literal("active"),
  v.literal("archived"),
  v.literal("quarantined"),
]);
const SkillRiskSchema = v.union([v.literal("low"), v.literal("medium"), v.literal("high")]);
const SkillValidationStatusSchema = v.union([
  v.literal("system"),
  v.literal("team"),
  v.literal("unverified"),
  v.literal("pending"),
  v.literal("passed"),
  v.literal("failed"),
]);

export const SkillSchema = v.object({
  id: v.string(),
  slug: v.string(),
  name: v.string(),
  description: v.string(),
  kind: SkillKindSchema,
  longDescription: v.nullable(v.string()),
  ownerTeamId: v.nullable(v.string()),
  createdBy: v.nullable(v.string()),
  visibility: SkillVisibilitySchema,
  category: v.string(),
  tags: v.array(v.string()),
  sourceKind: SkillSourceKindSchema,
  sourceUrl: v.nullable(v.string()),
  sourceRepo: v.nullable(v.string()),
  sourcePath: v.nullable(v.string()),
  license: v.nullable(v.string()),
  status: SkillStatusSchema,
  latestVersionId: v.nullable(v.string()),
  latestVersionLabel: v.nullable(v.string()),
  validationStatus: v.nullable(SkillValidationStatusSchema),
  riskLevel: SkillRiskSchema,
  fileCount: v.number(),
  sizeBytes: v.number(),
  sourceCommitSha: v.nullable(v.string()),
  likesCount: v.number(),
  installsCount: v.number(),
  runsCount: v.number(),
  activeUsers30d: v.number(),
  lastUsedAt: v.nullable(v.string()),
  likedByMe: v.boolean(),
  installed: v.boolean(),
  createdAt: v.string(),
  updatedAt: v.string(),
  coverUrl: v.nullable(v.string()),
  coverPosterUrl: v.nullable(v.string()),
});

export const SkillListResponseSchema = v.object({ skills: v.array(SkillSchema) });
export const SkillSingleResponseSchema = v.object({ skill: SkillSchema });

const PublicSkillSchema = v.object({
  id: v.string(),
  slug: v.string(),
  name: v.string(),
  description: v.string(),
  longDescription: v.nullable(v.string()),
  kind: SkillKindSchema,
  category: v.string(),
  tags: v.array(v.string()),
  sourceKind: v.union([v.literal("system"), v.literal("manual"), v.literal("github")]),
  visibility: v.union([v.literal("public"), v.literal("community")]),
  verified: v.boolean(),
  version: v.nullable(v.string()),
  author: v.nullable(
    v.object({ id: v.string(), displayName: v.string(), avatarUrl: v.nullable(v.string()), profileUrl: v.string() }),
  ),
  authorPrivate: v.boolean(),
  coverUrl: v.nullable(v.string()),
  coverPosterUrl: v.nullable(v.string()),
});
const PublicSkillListResponseSchema = v.object({ skills: v.array(PublicSkillSchema) });
const PublicSkillSingleResponseSchema = v.object({ skill: PublicSkillSchema });

const SkillFileSchema = v.object({
  path: v.string(),
  sizeBytes: v.number(),
  content: v.nullable(v.string()),
});
export const SkillFilesResponseSchema = v.object({
  skillId: v.string(),
  slug: v.string(),
  entrypoint: v.nullable(v.string()),
  files: v.array(SkillFileSchema),
});

const SkillBindingSchema = v.object({
  id: v.string(),
  skillId: v.string(),
  versionId: v.nullable(v.string()),
  teamId: v.string(),
  scopeType: v.union([v.literal("team"), v.literal("task"), v.literal("project"), v.literal("user")]),
  scopeId: v.nullable(v.string()),
  enabled: v.boolean(),
  priority: v.number(),
  createdAt: v.string(),
});
const SkillBindingResponseSchema = v.object({
  binding: SkillBindingSchema,
  skill: SkillSchema,
});
const SkillBindingsListResponseSchema = v.object({ bindings: v.array(SkillBindingSchema) });

export type SkillScope = "team" | "project" | "task" | "user";
export interface SkillBinding {
  teamId: string;
  scopeType: SkillScope;
  scopeId: string | null;
}

type RawSkill = v.InferOutput<typeof SkillSchema>;
type RawSkillFile = v.InferOutput<typeof SkillFileSchema>;

interface ListSkillsResponse {
  skills: readonly Skill[];
}

export interface SkillFilesResponse {
  skillId: string;
  slug: string;
  entrypoint: string | null;
  files: readonly SkillFile[];
}

export interface ListSkillsParams {
  kind?: SkillKind;
  sort?: SkillSortKey;
  taskId?: string | null;
  projectId?: string | null;
  q?: string;
  category?: string;
  sourceKind?: SkillSourceKind | "all";
  installed?: boolean;
  createdByMe?: boolean;
}

function adaptSkill(raw: RawSkill, files: readonly SkillFile[] = []): Skill {
  const validationStatus = raw.validationStatus ?? (raw.sourceKind === "system" ? "system" : "unverified");
  return {
    id: raw.id,
    slug: raw.slug,
    name: raw.name,
    description: raw.description,
    kind: raw.kind,
    longDescription: raw.longDescription ?? raw.description,
    ownerTeamId: raw.ownerTeamId,
    visibility: raw.visibility,
    category: raw.category,
    tags: raw.tags,
    sourceKind: raw.sourceKind,
    sourceUrl: raw.sourceUrl,
    scopeLabel:
      raw.visibility === "community"
        ? "Community"
        : raw.visibility === "public"
          ? "Public"
          : raw.visibility === "team"
            ? "Team"
            : "Private",
    verified: validationStatus === "system" || validationStatus === "passed",
    likesCount: raw.likesCount,
    installsCount: raw.installsCount,
    runsCount: raw.runsCount,
    activeUsersCount: raw.activeUsers30d,
    installed: raw.installed,
    likedByMe: raw.likedByMe,
    createdBy: raw.createdBy,
    status: raw.status,
    validationStatus,
    riskLevel: raw.riskLevel,
    sourceCommitSha: raw.sourceCommitSha,
    files,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    latestVersionId: raw.latestVersionId,
    latestVersionLabel: raw.latestVersionLabel,
    coverUrl: raw.coverUrl,
    coverPosterUrl: raw.coverPosterUrl,
  };
}

function adaptPublicSkill(raw: v.InferOutput<typeof PublicSkillSchema>): Skill {
  return adaptSkill({
    id: raw.id,
    slug: raw.slug,
    name: raw.name,
    description: raw.description,
    kind: raw.kind,
    longDescription: raw.longDescription,
    ownerTeamId: null,
    createdBy: raw.author?.id ?? null,
    visibility: raw.visibility,
    category: raw.category,
    tags: raw.tags,
    sourceKind: raw.sourceKind,
    sourceUrl: null,
    sourceRepo: null,
    sourcePath: null,
    license: null,
    status: "active",
    latestVersionId: null,
    latestVersionLabel: raw.version,
    validationStatus: raw.verified ? "passed" : "unverified",
    riskLevel: "low",
    fileCount: 0,
    sizeBytes: 0,
    sourceCommitSha: null,
    likesCount: 0,
    installsCount: 0,
    runsCount: 0,
    activeUsers30d: 0,
    lastUsedAt: null,
    likedByMe: false,
    installed: false,
    createdAt: "",
    updatedAt: "",
    coverUrl: raw.coverUrl,
    coverPosterUrl: raw.coverPosterUrl,
  });
}

function adaptSkillFile(raw: RawSkillFile): SkillFile {
  return {
    path: raw.path,
    content: raw.content ?? "",
    size: raw.sizeBytes,
  };
}

export function buildSkillsPath(params?: ListSkillsParams): string {
  const qs = new URLSearchParams();
  if (params?.kind) qs.set("kind", params.kind);
  if (params?.sort) qs.set("sort", params.sort);
  if (params?.projectId) {
    qs.set("scope_type", "project");
    qs.set("scope_id", params.projectId);
  } else if (params?.taskId) {
    qs.set("scope_type", "task");
    qs.set("scope_id", params.taskId);
  }
  if (params?.q?.trim()) qs.set("q", params.q.trim());
  if (params?.category && params.category !== "all") qs.set("category", params.category);
  const sourceKind = params?.sourceKind === "team" ? "manual" : params?.sourceKind;
  if (sourceKind && sourceKind !== "all") qs.set("source_kind", sourceKind);
  if (params?.installed) qs.set("installed", "true");
  if (params?.createdByMe) qs.set("created_by_me", "true");
  const query = qs.toString();
  return query ? `/skills?${query}` : "/skills";
}

function buildSkillPath(slug: string, params?: Pick<ListSkillsParams, "taskId" | "projectId">): string {
  const qs = new URLSearchParams();
  if (params?.projectId) {
    qs.set("scope_type", "project");
    qs.set("scope_id", params.projectId);
  } else if (params?.taskId) {
    qs.set("scope_type", "task");
    qs.set("scope_id", params.taskId);
  }
  const query = qs.toString();
  return `/skills/${encodeURIComponent(slug)}${query ? `?${query}` : ""}`;
}

export async function listSkills(params?: ListSkillsParams): Promise<ListSkillsResponse> {
  const res = await request<
    v.InferOutput<typeof SkillListResponseSchema> | v.InferOutput<typeof PublicSkillListResponseSchema>
  >(buildSkillsPath(params), {
    retry: false,
    schema: v.union([SkillListResponseSchema, PublicSkillListResponseSchema]),
  });
  return {
    skills: res.skills.map((skill) => ("authorPrivate" in skill ? adaptPublicSkill(skill) : adaptSkill(skill))),
  };
}

export async function createSkill(input: CreateSkillInput): Promise<{ skill: Skill }> {
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>("/skills", {
    method: "POST",
    // pattern-skip: RequestOptions body is a mutable record; boundary tests verify camelCase conversion.
    body: input as unknown as Record<string, unknown>,
    schema: SkillSingleResponseSchema,
  });
  return { skill: adaptSkill(res.skill) };
}

export async function updateSkill(slug: string, input: UpdateSkillInput): Promise<{ skill: Skill }> {
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>(`/skills/${encodeURIComponent(slug)}`, {
    method: "PATCH",
    // pattern-skip: RequestOptions body is a mutable record; boundary tests verify camelCase conversion.
    body: input as unknown as Record<string, unknown>,
    schema: SkillSingleResponseSchema,
  });
  return { skill: adaptSkill(res.skill) };
}

/** The cover picker offers exactly the stills and clips the cover upload route accepts. */
export const SKILL_COVER_ACCEPT = `${TREND_COVER_ACCEPT},${TREND_MOTION_ACCEPT}`;

const SKILL_COVER_EXTENSION = /\.(jpe?g|png|gif|webp|mp4|webm|mov)$/i;
const SKILL_COVER_TYPE_ERROR = "Choose a JPG, PNG, GIF, WebP, MP4, WebM, or MOV file.";
const SKILL_COVER_NOT_MEDIA_ERROR =
  "This file isn't a real image or video. Try a JPG, PNG, GIF, WebP, MP4, WebM, or MOV.";
const SKILL_COVER_TOO_LARGE_ERROR = "This file is too large. Images can be up to 10 MB and videos up to 100 MB.";

/**
 * The cover PUT's 400 body names the refused part in `fields` (snake_case, raw from `ApiError.body`).
 * Only the codes that mean "this file is not an allowed image or video" are admitted; any other code or
 * shape fails the parse and the server's own message passes through.
 */
const SkillCoverNotMediaSchema = v.object({
  fields: v.union([
    v.object({ content_type: v.picklist(["unsupported", "signature_mismatch"]) }),
    v.object({ size: v.literal("empty") }),
  ]),
});

/** Why a picked file cannot be a cover, checked on both its MIME type and its name; null when it can. */
export function skillCoverValidationError(file: File): string | null {
  if (!SKILL_COVER_EXTENSION.test(file.name)) return SKILL_COVER_TYPE_ERROR;
  return trendMediaValidationError(file);
}

/** Plain copy for a failed cover upload; the server's refusals become one user-facing sentence. */
export function skillCoverUploadErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 400 && v.is(SkillCoverNotMediaSchema, error.body)) return SKILL_COVER_NOT_MEDIA_ERROR;
    if (error.status === 413) return SKILL_COVER_TOO_LARGE_ERROR;
  }
  return error instanceof Error ? error.message : "Could not upload the cover.";
}

export async function uploadSkillCover(skillId: string, file: File): Promise<{ skill: Skill }> {
  const validationError = skillCoverValidationError(file);
  if (validationError) throw new Error(validationError);
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>(
    `/skills/${encodeURIComponent(skillId)}/cover`,
    {
      method: "PUT",
      body: file,
      headers: { "Content-Type": file.type.toLowerCase() },
      retry: false,
      timeout: 300_000,
      schema: SkillSingleResponseSchema,
    },
  );
  return { skill: adaptSkill(res.skill) };
}

export async function removeSkillCover(skillId: string): Promise<{ skill: Skill }> {
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>(
    `/skills/${encodeURIComponent(skillId)}/cover`,
    { method: "DELETE", schema: SkillSingleResponseSchema },
  );
  return { skill: adaptSkill(res.skill) };
}

export function splitSkillTags(value: string): string[] {
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

export async function getSkill(
  slug: string,
  params?: Pick<ListSkillsParams, "taskId" | "projectId">,
): Promise<Skill | null> {
  try {
    const res = await request<
      v.InferOutput<typeof SkillSingleResponseSchema> | v.InferOutput<typeof PublicSkillSingleResponseSchema>
    >(buildSkillPath(slug, params), {
      retry: false,
      schema: v.union([SkillSingleResponseSchema, PublicSkillSingleResponseSchema]),
    });
    return "authorPrivate" in res.skill ? adaptPublicSkill(res.skill) : adaptSkill(res.skill);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function getSkillFiles(slug: string, versionId?: string | null): Promise<SkillFilesResponse> {
  const versionQuery = versionId ? `?version_id=${encodeURIComponent(versionId)}` : "";
  const res = await request<v.InferOutput<typeof SkillFilesResponseSchema>>(
    `/skills/${encodeURIComponent(slug)}/files${versionQuery}`,
    {
      retry: false,
      schema: SkillFilesResponseSchema,
    },
  );
  return {
    skillId: res.skillId,
    slug: res.slug,
    entrypoint: res.entrypoint,
    files: res.files.map(adaptSkillFile),
  };
}

export async function likeSkill(slug: string): Promise<{ skill: Skill }> {
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>(
    `/skills/${encodeURIComponent(slug)}/like`,
    {
      method: "POST",
      schema: SkillSingleResponseSchema,
    },
  );
  return { skill: adaptSkill(res.skill) };
}

export async function unlikeSkill(slug: string): Promise<{ skill: Skill }> {
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>(
    `/skills/${encodeURIComponent(slug)}/like`,
    {
      method: "DELETE",
      schema: SkillSingleResponseSchema,
    },
  );
  return { skill: adaptSkill(res.skill) };
}

export async function bindSkill(
  slug: string,
  scopeType: SkillScope,
  scopeId: string | null,
): Promise<{ skill: Skill }> {
  const res = await request<v.InferOutput<typeof SkillBindingResponseSchema>>(
    `/skills/${encodeURIComponent(slug)}/bindings`,
    {
      method: "POST",
      body: scopeType === "team" || scopeType === "user" ? { scopeType } : { scopeType, scopeId },
      schema: SkillBindingResponseSchema,
    },
  );
  return { skill: adaptSkill(res.skill) };
}

export async function unbindSkill(
  slug: string,
  scopeType: SkillScope,
  scopeId: string | null,
): Promise<{ skill: Skill }> {
  const qs = new URLSearchParams({ scope_type: scopeType });
  if (scopeType !== "team" && scopeType !== "user" && scopeId) qs.set("scope_id", scopeId);
  const res = await request<v.InferOutput<typeof SkillSingleResponseSchema>>(
    `/skills/${encodeURIComponent(slug)}/bindings?${qs.toString()}`,
    {
      method: "DELETE",
      schema: SkillSingleResponseSchema,
    },
  );
  return { skill: adaptSkill(res.skill) };
}

export async function listSkillBindings(slug: string): Promise<{ bindings: SkillBinding[] }> {
  const res = await request<v.InferOutput<typeof SkillBindingsListResponseSchema>>(
    `/skills/${encodeURIComponent(slug)}/bindings`,
    { schema: SkillBindingsListResponseSchema },
  );
  return { bindings: res.bindings.map((b) => ({ teamId: b.teamId, scopeType: b.scopeType, scopeId: b.scopeId })) };
}

export async function bindSkillToProject(slug: string, projectId: string): Promise<{ skill: Skill }> {
  return bindSkill(slug, "project", projectId);
}

export async function bindSkillToTask(slug: string, taskId: string): Promise<{ skill: Skill }> {
  return bindSkill(slug, "task", taskId);
}

export async function unbindSkillFromProject(slug: string, projectId: string): Promise<{ skill: Skill }> {
  return unbindSkill(slug, "project", projectId);
}

export async function unbindSkillFromTask(slug: string, taskId: string): Promise<{ skill: Skill }> {
  return unbindSkill(slug, "task", taskId);
}
