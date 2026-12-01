import * as v from "valibot";
import { request } from "./client";

const ProjectIdSchema = v.pipe(v.string(), v.uuid());

export const ProjectFavoriteMutationResponseSchema = v.strictObject({
  projectId: ProjectIdSchema,
  isFavorite: v.boolean(),
});

export const ProjectFavoriteImportResponseSchema = v.strictObject({
  favoriteProjectIds: v.array(ProjectIdSchema),
  importClaimed: v.boolean(),
});

export type ProjectFavoriteMutationResponse = v.InferOutput<typeof ProjectFavoriteMutationResponseSchema>;
export type ProjectFavoriteImportResponse = v.InferOutput<typeof ProjectFavoriteImportResponseSchema>;

export async function favoriteProject(projectId: string): Promise<ProjectFavoriteMutationResponse> {
  return request<ProjectFavoriteMutationResponse>(`/projects/${encodeURIComponent(projectId)}/favorite`, {
    method: "POST",
    schema: ProjectFavoriteMutationResponseSchema,
  });
}

export async function unfavoriteProject(projectId: string): Promise<ProjectFavoriteMutationResponse> {
  return request<ProjectFavoriteMutationResponse>(`/projects/${encodeURIComponent(projectId)}/favorite`, {
    method: "DELETE",
    schema: ProjectFavoriteMutationResponseSchema,
  });
}

export async function importProjectFavorites(projectIds: readonly string[]): Promise<ProjectFavoriteImportResponse> {
  return request<ProjectFavoriteImportResponse>("/project-favorites/import", {
    method: "POST",
    body: { projectIds: [...projectIds] },
    schema: ProjectFavoriteImportResponseSchema,
  });
}
