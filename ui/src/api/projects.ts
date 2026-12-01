/**
 * Projects API wrapper. Relies on `client.ts request()` for snake↔camel
 * conversion (AGENTS.md § Non-negotiable implementation rules, §4 #21 — conversion happens ONCE at the
 * module boundary). Types are declared camelCase; the client converts
 * response keys from snake and request-body keys to snake.
 */

import { request } from "./client";
import {
  ActivityListSchema,
  CollaboratorListSchema,
  ProjectGetResponseSchema,
  ProjectListSchema,
  ProjectMessageListSchema,
  ProjectMessageSingleSchema,
  ProjectSingleSchema,
  TaskListSchema,
} from "./schemas";
import type { ServerTask } from "./types";

export interface Project {
  id: string;
  teamId: string;
  name: string;
  slug: string;
  description: string | null;
  visibility: "private" | "team";
  defaultAccess: "view" | "edit";
  kind: "standard" | "inbox";
  status: "active" | "archived";
  coverImagePath: string | null;
  workspaceModelEnabled: boolean;
  /**
   * The last Files-mirror refresh of this project's Drive hit a scan cap, so
   * Files may be missing paths and removed nothing (wire `files_mirror_incomplete`).
   */
  filesMirrorIncomplete?: boolean;
  marketplaceProjectId?: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  currentUserRole: "owner" | "editor" | "viewer";
  currentUserCanEdit: boolean;
  isFavorite: boolean;
  collaborators: ProjectCollaborator[];
}

export interface ProjectCollaborator {
  projectId: string;
  userId: string;
  name: string | null;
  email: string;
  avatarUrl: string | null;
  role: "owner" | "editor" | "viewer";
  accessReason: "owner" | "direct";
}

export interface ProjectActivityEntry {
  id: string;
  projectId: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  entityKind: "project" | "folder" | "file" | "share";
  entityId: string | null;
  action: "created" | "renamed" | "moved" | "uploaded" | "updated" | "deleted" | "shared" | "permissionChanged";
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ProjectStats {
  fileCount: string;
  taskCount: string;
  lastUpdated: string | null;
}

export interface ProjectMessage {
  id: string;
  projectId: string;
  authorId: string | null;
  body: string;
  taskId: string | null;
  parentMessageId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  name: string;
  description?: string | null;
  visibility?: "private" | "team";
  defaultAccess?: "view" | "edit";
}

export interface UpdateProjectInput {
  name?: string;
  description?: string | null;
  visibility?: "private" | "team";
  defaultAccess?: "view" | "edit";
  status?: "active" | "archived";
  coverImagePath?: string | null;
  workspaceModelEnabled?: boolean;
}

export async function listProjects(): Promise<Project[]> {
  const { projects } = await request<{ projects: Project[] }>("/projects", { schema: ProjectListSchema });
  return projects;
}

export async function createProject(input: CreateProjectInput): Promise<Project> {
  const { project } = await request<{ project: Project }>("/projects", {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ProjectSingleSchema,
  });
  return project;
}

export async function getProject(
  id: string,
): Promise<{ project: Project; stats: ProjectStats; activity: ProjectActivityEntry[] }> {
  const res = await request<{
    project: Project;
    stats: ProjectStats;
    activity: Array<ProjectActivityEntry & { action: string }>;
  }>(`/projects/${id}`, {
    schema: ProjectGetResponseSchema,
  });
  return { ...res, activity: normalizeActivity(res.activity) };
}

export async function updateProject(id: string, input: UpdateProjectInput): Promise<Project> {
  const { project } = await request<{ project: Project }>(`/projects/${id}`, {
    method: "PATCH",
    body: input as unknown as Record<string, unknown>,
    schema: ProjectSingleSchema,
  });
  return project;
}

export async function deleteProject(id: string): Promise<void> {
  await request<void>(`/projects/${id}`, { method: "DELETE" });
}

export async function listProjectCollaborators(projectId: string): Promise<ProjectCollaborator[]> {
  const { collaborators } = await request<{ collaborators: ProjectCollaborator[] }>(
    `/projects/${projectId}/collaborators`,
    {
      schema: CollaboratorListSchema,
    },
  );
  return collaborators;
}

export async function addProjectCollaborator(
  projectId: string,
  input: { userId: string; role: "editor" | "viewer" },
): Promise<ProjectCollaborator[]> {
  const { collaborators } = await request<{ collaborators: ProjectCollaborator[] }>(
    `/projects/${projectId}/collaborators`,
    {
      method: "POST",
      body: input as unknown as Record<string, unknown>,
      schema: CollaboratorListSchema,
    },
  );
  return collaborators;
}

export async function updateProjectCollaborator(
  projectId: string,
  userId: string,
  role: "editor" | "viewer",
): Promise<ProjectCollaborator[]> {
  const { collaborators } = await request<{ collaborators: ProjectCollaborator[] }>(
    `/projects/${projectId}/collaborators/${userId}`,
    {
      method: "PATCH",
      body: { role },
      schema: CollaboratorListSchema,
    },
  );
  return collaborators;
}

export async function deleteProjectCollaborator(projectId: string, userId: string): Promise<ProjectCollaborator[]> {
  const { collaborators } = await request<{ collaborators: ProjectCollaborator[] }>(
    `/projects/${projectId}/collaborators/${userId}`,
    {
      method: "DELETE",
      schema: CollaboratorListSchema,
    },
  );
  return collaborators;
}

export async function listProjectActivity(
  projectId: string,
  options: { limit?: number } = {},
): Promise<ProjectActivityEntry[]> {
  const qs = options.limit ? `?limit=${options.limit}` : "";
  const { activity } = await request<{ activity: Array<Omit<ProjectActivityEntry, "action"> & { action: string }> }>(
    `/projects/${projectId}/activity${qs}`,
    {
      schema: ActivityListSchema,
    },
  );
  return normalizeActivity(activity);
}

function normalizeActivity(
  entries: Array<Omit<ProjectActivityEntry, "action"> & { action: string }>,
): ProjectActivityEntry[] {
  return entries.map((entry) => ({
    ...entry,
    action:
      entry.action === "permission_changed" ? "permissionChanged" : (entry.action as ProjectActivityEntry["action"]),
  }));
}

/**
 * List tasks belonging to a project. Backend validates team access via
 * `withProjectAccess` — a cross-team id returns 404. Response shape
 * mirrors `GET /tasks` so the UI can reuse `TaskListSchema` +
 * `serverToTask` without a separate summary type.
 */
export async function listProjectTasks(projectId: string, options: { limit?: number } = {}): Promise<ServerTask[]> {
  const qs = options.limit ? `?limit=${options.limit}` : "";
  const { tasks } = await request<{ tasks: ServerTask[] }>(`/projects/${projectId}/tasks${qs}`, {
    schema: TaskListSchema,
  });
  return tasks;
}

export async function listProjectMessages(
  projectId: string,
  options: { limit?: number; before?: string } = {},
): Promise<{ messages: ProjectMessage[]; nextCursor: string | null }> {
  const qs = new URLSearchParams();
  if (options.limit) qs.set("limit", String(options.limit));
  if (options.before) qs.set("before", options.before);
  const query = qs.toString();
  return request<{ messages: ProjectMessage[]; nextCursor: string | null }>(
    `/projects/${projectId}/messages${query ? `?${query}` : ""}`,
    { schema: ProjectMessageListSchema },
  );
}

export async function listAllProjectMessages(projectId: string, maxPages = 10): Promise<ProjectMessage[]> {
  const messages: ProjectMessage[] = [];
  let before: string | undefined;
  for (let i = 0; i < maxPages; i++) {
    const page = await listProjectMessages(projectId, before ? { limit: 200, before } : { limit: 200 });
    messages.push(...page.messages);
    if (!page.nextCursor) return messages;
    before = page.nextCursor;
  }
  return messages;
}

export async function createProjectMessage(
  projectId: string,
  input: { body: string; taskId?: string | null; parentMessageId?: string | null },
): Promise<ProjectMessage> {
  const { message } = await request<{ message: ProjectMessage }>(`/projects/${projectId}/messages`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ProjectMessageSingleSchema,
  });
  return message;
}
