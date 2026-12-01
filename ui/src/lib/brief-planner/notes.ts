import { STORAGE_KEYS } from "../storage-keys";

/**
 * The notes typed once the brief is ready (AWE-243) live on this device until
 * the build carries them, so a reload or a return to the task keeps them.
 * Storage that refuses (private mode, quota) keeps them for this page only.
 */

/** The server's ceiling on a build's notes; a note past it is refused before it is accepted. */
export const MAX_BRIEF_NOTES_CHARS = 2_000;

function notesKey(taskId: string): string {
  return `${STORAGE_KEYS.briefNotes}:${taskId}`;
}

export function readBriefNotes(taskId: string): string[] {
  try {
    const raw = window.localStorage.getItem(notesKey(taskId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((note): note is string => typeof note === "string") : [];
  } catch {
    return [];
  }
}

export function writeBriefNotes(taskId: string, notes: string[]): void {
  try {
    if (notes.length === 0) window.localStorage.removeItem(notesKey(taskId));
    else window.localStorage.setItem(notesKey(taskId), JSON.stringify(notes));
  } catch {
    // The notes stay on the page; only a reload would lose them.
  }
}
