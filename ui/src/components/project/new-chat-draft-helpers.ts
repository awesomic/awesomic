import { STORAGE_KEYS } from "../../lib/storage-keys";
import { clearExpiredSessionDraftOwner, storedDraftBelongsTo, writeStorageItem } from "../../stores/auth-session-state";

const promptDraftFileIdentity = new WeakMap<File, number>();
let nextPromptDraftFileIdentity = 1;

export function fileIdentity(file: File | null | undefined): number | null {
  if (!file) return null;
  const existing = promptDraftFileIdentity.get(file);
  if (existing) return existing;
  const identity = nextPromptDraftFileIdentity;
  nextPromptDraftFileIdentity += 1;
  promptDraftFileIdentity.set(file, identity);
  return identity;
}

/**
 * The draft on screen, when it belongs to the account that is signed in now.
 *
 * The drafts carry the id of the account they belong to. The account that owns
 * a draft reads it; anyone else does not — the admin who returns from an
 * impersonation keeps their own session, and the client's draft is not theirs.
 */
export function readStoredPromptDraft(currentUserId: string | null | undefined): string {
  if (!storedDraftBelongsTo(currentUserId)) return "";
  try {
    return localStorage.getItem(STORAGE_KEYS.newTaskDraftText)?.trim() ?? "";
  } catch {
    return "";
  }
}

/**
 * Writes the draft on screen and claims it for the account writing it.
 *
 * The composer holds one draft, so the account writing it is the one it belongs
 * to. The stamp that named a previous owner is replaced by the writer, not
 * spent: the draft still goes back to the account it was written for when that
 * account returns, and a second tab adopting the same impersonation still hands
 * it back.
 *
 * Clearing an empty composer does not erase another account's draft: the writer
 * sees an empty composer precisely because the draft on screen is not theirs.
 */
export function persistPromptDraft(text: string, currentUserId: string | null | undefined): void {
  try {
    const prompt = text.trim();
    if (prompt) {
      localStorage.setItem(STORAGE_KEYS.newTaskDraftText, prompt);
      if (currentUserId) writeStorageItem(STORAGE_KEYS.expiredSessionDraftOwner, currentUserId);
      else clearExpiredSessionDraftOwner();
    } else if (storedDraftBelongsTo(currentUserId)) {
      localStorage.removeItem(STORAGE_KEYS.newTaskDraftText);
    }
  } catch {
    // Storage can be unavailable in private or embedded contexts.
  }
}

/**
 * The toast text for a submit that failed. A request the client timed out
 * reads "signal is aborted without reason" in the browser; say what happened.
 */
export function newChatStartErrorMessage(err: unknown): string {
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return "The server took too long to answer, so the chat was not started. Try again in a moment.";
  }
  return err instanceof Error ? err.message : "unknown";
}
