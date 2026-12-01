import { secureUuid } from "@/utils/uuid";

// Files another composer picked before handing its prompt to /explore (the Explore alternative's
// "+"). They stay in memory only: File objects cannot be stored, and a reload drops the hand-off.
// Each hand-off has an id that travels in the URL (?handoff=), so only the composer it was meant
// for can take the files; any other composer never sees them.
let handedOff: { id: string; files: File[] } | null = null;

/** Holds the files for the next composer and returns the id to pass it in `?handoff=`. */
export function handOffNewChatFiles(files: readonly File[]): string {
  const id = secureUuid();
  handedOff = { id, files: [...files] };
  return id;
}

/** The files handed off under `id`, once. Any older hand-off is dropped either way. */
export function takeHandedOffNewChatFiles(id: string): File[] {
  const current = handedOff;
  handedOff = null;
  return current?.id === id ? current.files : [];
}
