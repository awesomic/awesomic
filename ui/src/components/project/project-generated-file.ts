import type { ProjectFile } from "@/api/files";
import type { ServerTask } from "@/api/types";
import type { Task } from "@/stores/task-store";

export interface PartitionedProjectFiles {
  /** User-provided files: uploads, links, videos, design.md. */
  uploaded: ProjectFile[];
  /** Agent-produced artifacts (kind='generated_artifact'). */
  generated: ProjectFile[];
}

/**
 * Split a project's files into uploaded vs generated so the Files browser can
 * surface BOTH while keeping them visually distinct (ProjectListView renders
 * generated rows with a "Generated" badge). Before P2-7 the Files view dropped
 * every generated_artifact, so a project whose only content was the agent's
 * output showed "No files or folders yet" even though the Canvas view of the
 * same project listed the generation — looked like data loss.
 *
 * Order within each bucket is preserved; the caller sorts (newest-first) and
 * renders. Both views read the same project-scoped `project_files` set, so
 * unifying here cannot leak another project's artifacts.
 */
export function partitionProjectFiles(files: readonly ProjectFile[]): PartitionedProjectFiles {
  const uploaded: ProjectFile[] = [];
  const generated: ProjectFile[] = [];
  for (const file of files) {
    if (file.kind === "generated_artifact") generated.push(file);
    else uploaded.push(file);
  }
  return { uploaded, generated };
}

export function resolveGeneratedFileTaskId(
  file: ProjectFile,
  projectTasks: readonly ServerTask[],
  globalTasks: readonly Task[],
): string | null {
  if (file.kind !== "generated_artifact") return null;
  if (file.sourceTaskId) return file.sourceTaskId;
  if (!file.sourceRunId) return null;
  const sourceRunId = file.sourceRunId;

  const liveTask = globalTasks.find((task) => task.artifactRunId === sourceRunId || task.runId === sourceRunId);
  if (liveTask) return liveTask.id;

  const projectTask = projectTasks.find(
    (task) => task.artifactRunId === sourceRunId || task.latestRun?.id === sourceRunId,
  );
  return projectTask?.id ?? null;
}
