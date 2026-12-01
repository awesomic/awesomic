import { useCallback, useEffect, useRef, useState } from "react";

export const INLINE_RENAME_INPUT_CLASS = "min-w-0 border-0 bg-transparent p-0 text-current outline-none [font:inherit]";

export function resolveRename(current: string, draft: string): string | null {
  const next = draft.trim();
  if (!next || next === current) return null;
  return next;
}

/**
 * Decide what a single finalize attempt should submit. `alreadyFinished` is the
 * finalize-once guard: Enter/Escape close the editor, which unmounts the focused
 * input and fires a trailing blur — that second attempt must be a no-op so Enter
 * doesn't double-submit and Escape doesn't save the discarded draft.
 */
export function finalizeRename(alreadyFinished: boolean, save: boolean, current: string, draft: string): string | null {
  if (alreadyFinished || !save) return null;
  return resolveRename(current, draft);
}

export function useInlineRename({ value, onSubmit }: { value: string; onSubmit: (next: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const finishedRef = useRef(false);

  const start = useCallback(() => {
    finishedRef.current = false;
    setDraft(value);
    setEditing(true);
  }, [value]);

  const finish = useCallback(
    (save: boolean) => {
      const next = finalizeRename(finishedRef.current, save, value, draft);
      finishedRef.current = true;
      setEditing(false);
      if (next != null) onSubmit(next);
    },
    [draft, value, onSubmit],
  );

  const inputProps = {
    value: draft,
    size: Math.max(draft.length, 1),
    autoFocus: true,
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDraft(event.target.value),
    onBlur: () => finish(true),
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    },
    onFocus: (event: React.FocusEvent<HTMLInputElement>) => event.currentTarget.select(),
    // Titles often sit inside a card or row link. Stopping propagation keeps React
    // handlers out, but only preventDefault stops the browser from following the
    // enclosing <a> when the user clicks into the field to move the caret.
    onClick: (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    },
    onDoubleClick: (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    },
  };

  return { editing, start, inputProps };
}

/**
 * Starts the editor when a menu asks for a rename. The caller bumps `request`, a
 * counter, so the same ask twice still registers. Only a request made while
 * mounted counts: a title that remounts — after comment mode, or across a
 * viewport change — must not reopen an old one. `start` is held in a ref because
 * it closes over the current title, and rerunning on a title change would
 * reopen the input mid-edit.
 */
export function useRenameRequest(request: number, canEdit: boolean, start: () => void): void {
  const startRef = useRef(start);
  startRef.current = start;
  const handledRef = useRef(request);
  useEffect(() => {
    if (request === handledRef.current) return;
    handledRef.current = request;
    if (canEdit) startRef.current();
  }, [request, canEdit]);
}
