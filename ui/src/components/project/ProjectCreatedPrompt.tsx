import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";

/**
 * Floating prompt rendered after drop-to-create. Auto-focuses the rename
 * input, commits on Enter, and self-dismisses after a configurable window
 * (FINAL-PLAN §4.4 "Toast with auto-focused rename input + 10s undo").
 *
 * No zustand coupling — caller owns the project lifecycle; this widget is
 * pure UI + timer.
 */

const DEFAULT_WINDOW_MS = 10_000;

export interface ProjectCreatedPromptProps {
  defaultName: string;
  onCommit: (nextName: string) => void;
  onUndo: () => void;
  onTimeout: () => void;
  windowMs?: number;
}

export function ProjectCreatedPrompt({
  defaultName,
  onCommit,
  onUndo,
  onTimeout,
  windowMs = DEFAULT_WINDOW_MS,
}: ProjectCreatedPromptProps) {
  const [name, setName] = useState(defaultName);
  const [remainingMs, setRemainingMs] = useState(windowMs);
  const inputRef = useRef<HTMLInputElement>(null);
  const timeoutFiredRef = useRef(false);

  // Autofocus + select-all so the user can immediately overwrite the derived name.
  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // Countdown tick — drives the ring + fires onTimeout exactly once.
  useEffect(() => {
    const start = Date.now();
    const id = window.setInterval(() => {
      const remaining = Math.max(0, windowMs - (Date.now() - start));
      setRemainingMs(remaining);
      if (remaining <= 0 && !timeoutFiredRef.current) {
        timeoutFiredRef.current = true;
        window.clearInterval(id);
        onTimeout();
      }
    }, 100);
    return () => window.clearInterval(id);
  }, [windowMs, onTimeout]);

  const commit = () => {
    const trimmed = name.trim();
    if (trimmed && trimmed !== defaultName) onCommit(trimmed);
    else onTimeout();
  };

  const secondsLeft = Math.ceil(remainingMs / 1000);

  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "fixed top-4 right-4 z-50 flex w-80 flex-col gap-3",
        "rounded-lg border border-foreground/20 bg-card p-4 shadow-soft",
      )}
    >
      <header className="flex items-baseline justify-between gap-2">
        <h3 className="font-heading text-sm font-semibold text-foreground">Project created</h3>
        <span className="text-xs font-mono text-muted-foreground/60 tabular-nums">{secondsLeft}s</span>
      </header>
      <p className="text-xs text-muted-foreground">Rename now or keep the default.</p>
      <input
        ref={inputRef}
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onTimeout();
          }
        }}
        className="rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground focus:border-border-accent focus:outline-none"
        maxLength={200}
      />
      <footer className="flex items-center justify-between gap-2">
        <Button
          variant="ghost"
          size="sm"
          onClick={onUndo}
          className="h-auto p-0 text-xs font-medium text-muted-foreground hover:text-destructive"
        >
          Undo
        </Button>
        <Button size="sm" onClick={commit} className="px-2.5 py-1 text-xs">
          Rename
        </Button>
      </footer>
    </div>
  );
}
