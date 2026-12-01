/**
 * Decide what to persist when an editable title is submitted (Enter/blur).
 *
 * Returns the trimmed value when it is a genuine change, or `null` for a no-op
 * — empty/whitespace, or unchanged after trimming — so the caller can skip the
 * API write and just exit edit mode without clobbering the title with "".
 */
export function commitTitle(current: string, draft: string): string | null {
  const trimmed = draft.trim();
  if (!trimmed) return null;
  if (trimmed === current) return null;
  return trimmed;
}
