import { useContext } from "react";
import { UNSAFE_LocationContext } from "react-router-dom";
import { useProjectStore } from "../../stores/project-store";
import { useTaskStore } from "../../stores/task-store";
import { menuProjectId } from "../tabs/TabLauncher";

/**
 * The project the surrounding page belongs to: the pane's own address (a
 * project route names it; a chat route names its task, whose project it is),
 * else the window's active project. Read without `useLocation`, so a component
 * rendered outside a router (a reply in a test, a preview) still renders.
 */
export function useContextProjectId(): string | null {
  const pathname = useContext(UNSAFE_LocationContext)?.location?.pathname ?? "";
  const tasks = useTaskStore((state) => state.tasks);
  const storedProjectId = useProjectStore((state) => state.activeProjectId);
  return menuProjectId(pathname, tasks, storedProjectId);
}
