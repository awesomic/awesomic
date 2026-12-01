import { useEffect, useState } from "react";

/**
 * Local draft for a controlled numeric/text field whose committed value lives in
 * the store. While the input is focused the draft is authoritative (so typing
 * isn't clobbered by the round-tripped store value); on blur it re-syncs.
 */
export function useDraft(value: string): {
  draft: string;
  setDraft: (v: string) => void;
  focusProps: { onFocus: () => void; onBlur: () => void };
} {
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setDraft(value);
  }, [value, editing]);
  return {
    draft,
    setDraft,
    focusProps: { onFocus: () => setEditing(true), onBlur: () => setEditing(false) },
  };
}
