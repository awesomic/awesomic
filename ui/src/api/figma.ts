/**
 * Figma API wrapper. Two surfaces:
 *
 *   addFigmaFile(projectId, url)  — POST /api/projects/:id/figma-files
 *   getFigmaOAuthStatus() / startFigmaOAuth() / disconnectFigmaOAuth()
 *
 * Boundary discipline (AGENTS.md): Valibot schemas on every response
 * so a backend rename / field drop fails loud with `ApiError(schema_mismatch)`
 * instead of `undefined` deep in a component.
 */

import * as v from "valibot";
import { ApiError, request } from "./client";

// ── Response schemas ──────────────────────────────────────────────────

// Boundary note: server stores metadata as JSONB with snake_case keys;
// `request()` runs snakeToCamel over the full response (incl. nested
// metadata), so the UI sees camelCase here. Keep this schema camelCase
// to match what arrives post-conversion.
const FigmaFileMetadataSchema = v.object({
  source: v.literal("figma"),
  fileKey: v.string(),
  nodeId: v.nullable(v.string()),
  kind: v.string(),
  thumbnailUrl: v.nullable(v.string()),
  frameCount: v.nullable(v.number()),
  lastModified: v.nullable(v.string()),
  documentVersion: v.nullable(v.string()),
  metaSource: v.picklist(["rest", "oembed"]),
  canonicalUrl: v.string(),
  og: v.optional(
    v.object({
      title: v.string(),
      image: v.nullable(v.string()),
      domain: v.string(),
      favicon: v.string(),
    }),
  ),
});

const AddFigmaFileResponseSchema = v.object({
  file: v.object({
    id: v.string(),
    projectId: v.string(),
    parentFolderId: v.nullable(v.string()),
    kind: v.literal("link"),
    name: v.string(),
    externalUrl: v.string(),
    metadata: FigmaFileMetadataSchema,
    uploadStatus: v.literal("active"),
    uploadedBy: v.nullable(v.string()),
    createdAt: v.string(),
    updatedAt: v.string(),
  }),
  figma: v.object({
    source: v.picklist(["rest", "oembed"]),
    frameCount: v.nullable(v.number()),
    thumbnailUrl: v.nullable(v.string()),
  }),
});

export type AddFigmaFileResponse = v.InferOutput<typeof AddFigmaFileResponseSchema>;

// ── URL parsing helpers (UI-side for instant feedback) ────────────────

const FIGMA_URL_RE = /^https?:\/\/(?:www\.)?figma\.com\/(file|design|proto|board)\/[A-Za-z0-9]{10,64}(\/|$|\?)/;

export function looksLikeFigmaUrl(input: string): boolean {
  return FIGMA_URL_RE.test(input.trim());
}

// ── Request builders ─────────────────────────────────────────────────

interface AddFigmaFileInput {
  projectId: string;
  url: string;
  parentFolderId?: string | null;
}

export function buildAddFigmaFileRequest(input: AddFigmaFileInput): {
  path: string;
  body: Record<string, unknown>;
} {
  return {
    path: `/projects/${input.projectId}/figma-files`,
    body: {
      url: input.url,
      parent_folder_id: input.parentFolderId ?? null,
    },
  };
}

// ── Calls ────────────────────────────────────────────────────────────

export async function addFigmaFile(input: AddFigmaFileInput): Promise<AddFigmaFileResponse> {
  const { path, body } = buildAddFigmaFileRequest(input);
  return request<AddFigmaFileResponse>(path, {
    method: "POST",
    body,
    schema: AddFigmaFileResponseSchema,
  });
}

// ── Figma OAuth (per-user) ────────────────────────────────────────────

const FigmaOAuthStatusSchema = v.variant("connected", [
  v.object({
    connected: v.literal(true),
    figmaUserHandle: v.nullable(v.string()),
    expiresAt: v.string(),
    scopes: v.array(v.string()),
    oauthConfigured: v.literal(true),
  }),
  v.object({
    connected: v.literal(false),
    oauthConfigured: v.boolean(),
  }),
]);

export type FigmaOAuthStatus = v.InferOutput<typeof FigmaOAuthStatusSchema>;

export async function getFigmaOAuthStatus(): Promise<FigmaOAuthStatus> {
  return request<FigmaOAuthStatus>("/integrations/figma/oauth", {
    schema: FigmaOAuthStatusSchema,
  });
}

export async function disconnectFigmaOAuth(): Promise<void> {
  await request<{ connected: false }>("/integrations/figma/oauth", { method: "DELETE" });
}

/**
 * Trigger the OAuth handshake. Browser-only — relies on `window.location` for
 * the 302 dance through figma.com. Pass the path the UI should return to
 * after Figma redirects back (defaults to `/team-settings`).
 */
export function startFigmaOAuth(returnTo: string = "/team-settings"): void {
  // The backend route is mounted under /api, but `request()` knows the
  // base; window.location.href needs an absolute browser-facing path.
  // Co-locate base resolution with the existing request helper to keep
  // dev/prod URL handling consistent.
  const params = new URLSearchParams({ return_to: returnTo });
  window.location.href = `/api/integrations/figma/oauth/start?${params.toString()}`;
}

// ── Friendly error messages ─────────────────────────────────────────

export function describeFigmaError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : "Something went wrong";
  const body = err.body as { error?: string; message?: string; status?: number } | undefined;
  switch (body?.error) {
    case "figma_file_already_added":
      return body.message ?? "This Figma file is already in this project.";
    case "figma_token_invalid":
      return "The connected Figma account can't access this file. Reconnect Figma in Apps.";
    case "figma_token_missing":
      return "Figma isn't connected. Connect Figma in Apps for this project.";
    case "figma_metadata_unavailable":
      return (
        body.message ?? "Couldn't fetch this Figma file. Share it as 'Anyone with the link' or connect Figma in Apps."
      );
    case "figma_api_error":
      if (body.status === 429) {
        return "Figma is rate-limiting requests right now. Wait a minute and try again.";
      }
      return body.message ?? `Figma API error (${body.status ?? "unknown"}).`;
    case "encryption_not_configured":
      return "The server isn't configured to store tokens. Ask your operator to set FIGMA_PAT_ENC_KEY.";
    case "name_conflict":
      return body.message ?? "Couldn't find a unique name for this file.";
    default:
      return body?.message ?? err.message;
  }
}
