/**
 * A composer send that answers the task's brief instead of starting a turn
 * (#4468). The brief holds the task's first message, so the words go to the
 * brief's answer and no turn is started; files and picks stay in the composer
 * for the build.
 *
 * The composer hands in its own state as callbacks, so this owns the whole
 * transaction: refuse files, clear the draft optimistically, and put the
 * draft back when the answer could not land.
 */

/** Shown when a file is sent while the brief holds the task: it would never reach the build. */
export const BRIEF_ANSWER_FILES_ERROR = "Files go with your build: send them once it has started.";

/** The composer state the brief answer reads and writes. */
export interface BriefAnswerComposer<Snapshot> {
  /** The draft as it is now, to put back when the answer fails. */
  snapshot: () => Snapshot;
  clear: () => void;
  restore: (snapshot: Snapshot) => void;
  setSending: (sending: boolean) => void;
  setError: (message: string | null) => void;
  focus: () => void;
}

export async function submitBriefAnswer<Snapshot>(input: {
  text: string;
  /** Whether the draft carries a file or an attachment. */
  hasFiles: boolean;
  answer: (text: string) => Promise<void>;
  composer: BriefAnswerComposer<Snapshot>;
}): Promise<void> {
  const { text, hasFiles, answer, composer } = input;
  if (hasFiles) {
    composer.setError(BRIEF_ANSWER_FILES_ERROR);
    return;
  }
  if (!text.trim()) return;
  const snapshot = composer.snapshot();
  composer.setSending(true);
  composer.setError(null);
  composer.clear();
  try {
    await answer(text);
  } catch (err) {
    // A send that could not land keeps the words.
    composer.restore(snapshot);
    composer.setError(err instanceof Error ? err.message : String(err));
    composer.focus();
  } finally {
    composer.setSending(false);
  }
}
