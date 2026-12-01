import { HugeiconsIcon } from "@hugeicons/react";
import { useEffect, useRef, useState } from "react";
import { Search01Icon } from "@/components/maia/hugeicons";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui";
import { cn } from "@/components/ui/cn";

const RECENTS_SEARCH_DEBOUNCE_MS = 300;
/** The server reads at most 200 characters; stop typing there instead of silently cutting. */
const RECENTS_SEARCH_MAX_CHARS = 200;
/** The server rejects shorter queries (`MIN_TASK_LIST_SEARCH_CHARS` in worker routes/tasks.ts): one letter matches nearly everything. */
const RECENTS_SEARCH_MIN_CHARS = 2;

/** The search a typed text asks for: trimmed, and none until it is long enough to narrow anything. */
function searchFor(text: string): string {
  const trimmed = text.trim();
  return trimmed.length >= RECENTS_SEARCH_MIN_CHARS ? trimmed : "";
}

interface RecentsSearchInputProps {
  /** The search the list currently shows. */
  value: string;
  /**
   * Called with the trimmed text once typing pauses, or at once when the box is
   * cleared. Text shorter than two characters commits as no search.
   */
  onCommit: (value: string) => void;
  className?: string;
}

/**
 * Recents search box: finds chats by title or by anything said in them.
 * Typing stays local and commits after a short pause, so the list refetches
 * once per phrase instead of once per keystroke. Enter, and clearing (the
 * field's own ×, Escape, or deleting the text), skip the pause.
 */
export function RecentsSearchInput({ value, onCommit, className }: RecentsSearchInputProps) {
  const [text, setText] = useState(value);
  const committed = useRef(value);
  const commit = useRef(onCommit);
  commit.current = onCommit;

  useEffect(() => {
    const next = searchFor(text);
    if (next === committed.current) return;
    const timer = window.setTimeout(
      () => {
        committed.current = next;
        commit.current(next);
      },
      next ? RECENTS_SEARCH_DEBOUNCE_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [text]);

  const commitNow = () => {
    const next = searchFor(text);
    if (next === committed.current) return;
    committed.current = next;
    commit.current(next);
  };

  return (
    <InputGroup className={cn("phone:h-11!", className)}>
      <InputGroupAddon>
        <HugeiconsIcon icon={Search01Icon} strokeWidth={2} aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        className="phone:h-full! phone:text-base!"
        aria-label="Search chats"
        placeholder="Search chats and messages"
        enterKeyHint="search"
        maxLength={RECENTS_SEARCH_MAX_CHARS}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          // Enter searches now and drops the phone keyboard so the results are visible.
          event.preventDefault();
          commitNow();
          event.currentTarget.blur();
        }}
      />
    </InputGroup>
  );
}
