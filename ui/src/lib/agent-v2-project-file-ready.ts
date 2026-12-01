import {
  type ProjectEventEnvelope,
  type ProjectFileReadyEvent,
  parseProjectFileReadyEvent,
} from "../hooks/useProjectEvents";

export function reconcileProjectFileReadyHint(input: {
  envelope: ProjectEventEnvelope;
  taskId: string | null;
  sessionId: string | null;
  reconcileProjectFiles: () => void;
  /** The same sync pass can tombstone folder rows (agent `rmdir`), so the
   *  cached folder tree must reconcile together with the files — otherwise a
   *  deleted folder stays visible and selectable until a full reload. */
  reconcileProjectFolders: () => void;
}): ProjectFileReadyEvent | null {
  const ready = parseProjectFileReadyEvent(input.envelope);
  if (!ready) return null;
  input.reconcileProjectFiles();
  input.reconcileProjectFolders();
  return ready.taskId === input.taskId && ready.sessionId === input.sessionId ? ready : null;
}
