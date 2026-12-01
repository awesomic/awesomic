import { create } from "zustand";
import {
  type ProjectComputerStatus,
  type ProjectEventEnvelope,
  parseProjectComputerStatusEvent,
} from "../hooks/useProjectEvents";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * The last `project_computer_status` each open project page heard. The Files
 * upload tray, the Files save button and the chat pending row read it to say
 * "Starting the project computer…" while a sleeping project wakes.
 */
interface ProjectComputerStore {
  statuses: Record<string, ProjectComputerStatus>;
  record: (projectId: string, status: ProjectComputerStatus) => void;
  reset: () => void;
}

export const useProjectComputerStore = create<ProjectComputerStore>()((set) => ({
  statuses: {},
  record: (projectId, status) => set((state) => ({ statuses: { ...state.statuses, [projectId]: status } })),
  reset: () => set({ statuses: {} }),
}));

registerAuthenticatedStateReset("project-computer-store", () => useProjectComputerStore.getState().reset());

/** Feed one project-channel envelope; anything but a valid status event is ignored. */
export function recordProjectComputerEvent(projectId: string | null | undefined, envelope: ProjectEventEnvelope): void {
  const status = parseProjectComputerStatusEvent(envelope);
  if (projectId && status) useProjectComputerStore.getState().record(projectId, status);
}

export function useProjectComputerStarting(projectId: string | null | undefined): boolean {
  return useProjectComputerStore((state) => (projectId ? state.statuses[projectId] === "starting" : false));
}
