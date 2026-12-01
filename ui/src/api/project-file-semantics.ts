/**
 * Project file semantics API wrapper. Mirrors backend
 * `worker-engine/src/api/routes/project-file-semantics.ts` (commit fd2821f2).
 *
 * Endpoints:
 *   PUT    /api/project-files/:file_id/semantics  user override
 *   DELETE /api/project-files/:file_id/semantics  clear (back to heuristic)
 *
 * `classified_by='user'` writes always win over agent/heuristic — the HTTP
 * route is the only path that sets it. DELETE is idempotent (204 either way).
 *
 * Pattern parity (AGENTS.md): paired __tests__, Valibot at boundary,
 * camelCase types end-to-end (snake↔camel handled at api/client.ts).
 */

import * as v from "valibot";
import { request } from "./client";

const AssetClassSchema = v.picklist([
  "logo",
  "font",
  "color_palette",
  "mascot",
  "background_image",
  "banner",
  "graphic",
  "presentation_pdf",
  "figma",
  "website",
  "screenshot",
  "copy_doc",
  "generated_artifact",
  "other",
]);

const AssetAuthoritySchema = v.picklist([
  "canonical",
  "strict_reuse",
  "reference_only",
  "inspiration",
  "deprecated",
  "forbidden",
]);

const ReusePolicySchema = v.picklist(["reusable", "strict_reuse", "reference_only", "ask_first", "forbidden"]);

const ClassifiedBySchema = v.picklist(["heuristic", "agent", "user"]);

export const ProjectFileSemanticsSchema = v.object({
  fileId: v.string(),
  assetClass: AssetClassSchema,
  authority: AssetAuthoritySchema,
  reusePolicy: ReusePolicySchema,
  classifiedBy: ClassifiedBySchema,
  classifiedAt: v.string(),
  metadata: v.record(v.string(), v.unknown()),
  updatedAt: v.string(),
});

const ProjectFileSemanticsResponseSchema = v.object({ semantics: ProjectFileSemanticsSchema });

const ProjectFileSemanticsNullableSchema = v.object({
  semantics: v.nullable(ProjectFileSemanticsSchema),
});

export const ClassifiedFileSchema = v.object({
  fileId: v.string(),
  fileName: v.string(),
  folderName: v.nullable(v.string()),
  assetClass: AssetClassSchema,
  authority: AssetAuthoritySchema,
  reusePolicy: ReusePolicySchema,
  classifiedBy: ClassifiedBySchema,
});
const ClassifiedFilesResponseSchema = v.object({ files: v.array(ClassifiedFileSchema) });
export type ClassifiedFile = v.InferOutput<typeof ClassifiedFileSchema>;

export type AssetClass = v.InferOutput<typeof AssetClassSchema>;
export type AssetAuthority = v.InferOutput<typeof AssetAuthoritySchema>;
export type ReusePolicy = v.InferOutput<typeof ReusePolicySchema>;
export type ProjectFileSemantics = v.InferOutput<typeof ProjectFileSemanticsSchema>;

export interface PutSemanticsInput {
  assetClass: AssetClass;
  authority: AssetAuthority;
  reusePolicy: ReusePolicy;
}

export async function getProjectFileSemantics(fileId: string): Promise<ProjectFileSemantics | null> {
  const { semantics } = await request<{ semantics: ProjectFileSemantics | null }>(
    `/project-files/${fileId}/semantics`,
    {
      schema: ProjectFileSemanticsNullableSchema,
    },
  );
  return semantics;
}

export async function listClassifiedFiles(projectId: string): Promise<ClassifiedFile[]> {
  const { files } = await request<{ files: ClassifiedFile[] }>(`/projects/${projectId}/classified-files`, {
    schema: ClassifiedFilesResponseSchema,
  });
  return files;
}

export async function putProjectFileSemantics(fileId: string, input: PutSemanticsInput): Promise<ProjectFileSemantics> {
  const { semantics } = await request<{ semantics: ProjectFileSemantics }>(`/project-files/${fileId}/semantics`, {
    method: "PUT",
    body: input as unknown as Record<string, unknown>,
    schema: ProjectFileSemanticsResponseSchema,
  });
  return semantics;
}

export async function clearProjectFileSemantics(fileId: string): Promise<void> {
  await request<void>(`/project-files/${fileId}/semantics`, { method: "DELETE" });
}
