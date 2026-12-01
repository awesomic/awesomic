import type { Project } from "../api/projects";

export type ProjectListMutation =
  | {
      generation: number;
      kind: "upsert";
      phase: "pending" | "committed";
      project: Project;
    }
  | {
      generation: number;
      kind: "delete";
      phase: "pending" | "committed";
    };

export interface ProjectListReconciliation {
  projects: Project[];
  acknowledgedMutationIds: string[];
}

function requestCanAcknowledge(
  id: string,
  mutation: ProjectListMutation,
  mutationGenerationsAtRequestStart: Readonly<Record<string, number>>,
): boolean {
  return mutation.phase === "committed" && (mutationGenerationsAtRequestStart[id] ?? 0) >= mutation.generation;
}

/**
 * Reconcile a project-list response with explicit per-id local writes.
 * Server absence is authoritative unless a causal upsert/delete record still
 * protects that id. A response may clear a record only when its request began
 * after the mutation and the returned row (or absence) acknowledges it.
 */
export function reconcileProjectList(
  serverProjects: Project[],
  mutations: Readonly<Record<string, ProjectListMutation>>,
  mutationGenerationsAtRequestStart: Readonly<Record<string, number>>,
): ProjectListReconciliation {
  const acknowledgedMutationIds: string[] = [];
  const serverIds = new Set(serverProjects.map((project) => project.id));
  const projects = serverProjects.flatMap((serverProject) => {
    const mutation = mutations[serverProject.id];
    if (!mutation) return [serverProject];
    if (mutation.kind === "delete") return [];

    const serverCaughtUp = serverProject.updatedAt >= mutation.project.updatedAt;
    if (requestCanAcknowledge(serverProject.id, mutation, mutationGenerationsAtRequestStart) && serverCaughtUp) {
      acknowledgedMutationIds.push(serverProject.id);
      return [serverProject];
    }
    return [mutation.project];
  });

  for (const [id, mutation] of Object.entries(mutations)) {
    if (serverIds.has(id)) continue;
    if (mutation.kind === "upsert") {
      projects.unshift(mutation.project);
      continue;
    }
    if (requestCanAcknowledge(id, mutation, mutationGenerationsAtRequestStart)) {
      acknowledgedMutationIds.push(id);
    }
  }

  return { projects, acknowledgedMutationIds };
}
