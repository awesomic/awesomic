export interface PromptTranscriptInsertion {
  value: string;
  cursor: number;
}

/** Insert dictation without gluing it to the surrounding prompt text. */
export function insertPromptTranscript(
  currentValue: string,
  rawTranscript: string,
  selectionStart: number,
  selectionEnd: number,
): PromptTranscriptInsertion {
  const transcript = rawTranscript.trim();
  const start = Math.max(0, Math.min(selectionStart, currentValue.length));
  const end = Math.max(start, Math.min(selectionEnd, currentValue.length));
  if (!transcript) return { value: currentValue, cursor: start };

  const before = currentValue.slice(0, start);
  const after = currentValue.slice(end);
  const leadingSpace = before.length > 0 && !/\s$/.test(before) ? " " : "";
  const trailingSpace = after.length > 0 && !/^\s/.test(after) ? " " : "";
  const inserted = `${leadingSpace}${transcript}${trailingSpace}`;

  return {
    value: `${before}${inserted}${after}`,
    cursor: before.length + leadingSpace.length + transcript.length,
  };
}
