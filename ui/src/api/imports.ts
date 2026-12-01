/**
 * Imports API wrapper — Feature 08, spec §3.2.
 * Mirrors backend `routes/imports.ts` + migration 062.
 *
 * Types are camelCase end-to-end. The shared `request()` transport in
 * `client.ts` handles snake↔camel conversion at the API boundary
 * (AGENTS.md § Non-negotiable implementation rules) — UI consumers should never see snake_case keys.
 */

import { request } from "./client";
import { ImportListSchema, ImportSingleSchema } from "./schemas";

export type ImportType = "figma" | "github" | "web_grab" | "file_folder" | "skill" | "design_system" | "project";

export type ImportStatus = "pending" | "ready" | "failed";

export interface ImportRow {
  id: string;
  taskId: string;
  type: ImportType;
  label: string;
  payload: Record<string, unknown>;
  sizeBytes: number;
  status: ImportStatus;
  statusMessage: string | null;
  createdAt: string;
}

/**
 * Web grab payload — Fix-D commit 20.
 *
 * Carries only the URL. The chip lands `status='ready'` immediately at
 * attach time; the researcher's MANDATORY FIRST ACTION calls `browse_url`
 * at run start, which writes screenshot, design tokens, section manifest,
 * and clone HTML under `<run>/reference/{domain}-*` — UI never reads those
 * artifacts directly.
 */
export interface WebGrabPayload {
  capturedUrl: string;
}

export interface CreateImportInput {
  taskId: string;
  type: ImportType;
  label: string;
  payload: Record<string, unknown>;
  sizeBytes?: number;
}

export function buildListImportsPath(taskId: string): string {
  return `/imports?${new URLSearchParams({ task_id: taskId }).toString()}`;
}

export function buildCreateImportRequest(input: CreateImportInput): {
  path: string;
  body: Record<string, unknown>;
} {
  return {
    path: "/imports",
    body: input as unknown as Record<string, unknown>,
  };
}

export async function listImports(taskId: string): Promise<ImportRow[]> {
  const { imports } = await request<{ imports: ImportRow[] }>(buildListImportsPath(taskId), {
    schema: ImportListSchema,
  });
  return imports;
}

export async function createImport(input: CreateImportInput): Promise<ImportRow> {
  const { path, body } = buildCreateImportRequest(input);
  const { import: row } = await request<{ import: ImportRow }>(path, {
    method: "POST",
    body,
    schema: ImportSingleSchema,
  });
  return row;
}

export async function deleteImport(importId: string): Promise<void> {
  await request<void>(`/imports/${importId}`, { method: "DELETE" });
}
