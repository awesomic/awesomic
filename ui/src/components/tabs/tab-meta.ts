import { displayPaths } from "../../lib/display-paths";
import type { TabDescriptor } from "../../stores/tabs-store";
import type { Task } from "../../stores/task-store";

type TitleTask = Pick<Task, "id" | "title" | "brief">;

/** The chat a tab belongs to — its own chat, or the chat whose panel it shows. */
export function tabTaskId(path: string): string | null {
  const pathname = path.split("?")[0] ?? "";
  return pathname.match(/^\/(?:tasks|agent-v2|inbox)\/([^/]+)$/)?.[1] ?? null;
}

/** A tab's shown name; a chat title reads machine paths plainly (`displayPaths`). */
export function tabTitle(tab: TabDescriptor, task: TitleTask | null | undefined): string {
  return displayPaths(rawTabTitle(tab, task));
}

function rawTabTitle(tab: TabDescriptor, task: TitleTask | null | undefined): string {
  if (tab.kind === "chat" && task) return task.title?.trim() || tab.title?.trim() || task.brief.trim() || "Chat";
  if (tab.title?.trim()) return tab.title;
  if (tab.kind === "browser") return "New tab";
  if (tab.kind === "link") {
    try {
      return new URL(new URLSearchParams(tab.path.split("?")[1] ?? "").get("url") ?? "").host;
    } catch {
      return "Link";
    }
  }
  const pathWithoutQuery = tab.path.split("?")[0] ?? "";
  if (tab.kind === "chat") return pathWithoutQuery.split("/").pop() || "Chat";
  if (pathWithoutQuery.endsWith("/files")) return "Files";
  const query = new URLSearchParams(tab.path.split("?")[1] ?? "");
  // Task-route previews carry the artifact path in the `file` param
  // (agent-v2-route-state.ts contract).
  const raw = query.get("file") ?? query.get("path") ?? pathWithoutQuery.split("/").pop();
  return raw?.split("/").pop() || (tab.kind === "preview" ? "Preview" : "File");
}

type TooltipRow = { label: string; value: string };

/** Which chat and project a tab belongs to, so a tab named only "Files" or "Preview" can be told apart. */
export function tabTooltipRows(
  tab: TabDescriptor,
  tasks: Pick<Task, "id" | "title" | "brief" | "projectId">[],
  projects: { id: string; name: string }[],
): TooltipRow[] {
  if (tab.kind === "link") return [];
  const pathname = tab.path.split("?")[0] ?? "";
  const taskId = tabTaskId(tab.path);
  const task = taskId ? tasks.find((item) => item.id === taskId) : null;
  const projectId = task?.projectId ?? pathname.match(/^\/projects\/([^/]+)/)?.[1] ?? null;
  const project = projectId ? projects.find((item) => item.id === projectId) : null;
  const rows: TooltipRow[] = [];
  const chat = task?.title?.trim() || task?.brief?.trim();
  if (chat) rows.push({ label: "Chat", value: displayPaths(chat) });
  if (project?.name.trim()) rows.push({ label: "Project", value: project.name.trim() });
  return rows;
}
