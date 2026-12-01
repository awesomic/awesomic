import { useCallback, useState } from "react";
import { type CopyOutcome, copyText } from "@/lib/clipboard";

/**
 * Leaves the visible value selected after a failed copy, so the manual shortcut works at once.
 */
function selectForManualCopy(target: HTMLElement | null | undefined): void {
  if (!target || typeof document.createRange !== "function") return;
  const range = document.createRange();
  range.selectNodeContents(target);
  const selection = window.getSelection?.();
  selection?.removeAllRanges();
  selection?.addRange(range);
  target.focus();
}

/** Copy state for a button that shows "Copied" and, on failure, a manual copy hint. */
export function useClipboard() {
  const [copied, setCopied] = useState(false);
  const [manualCopy, setManualCopy] = useState(false);
  const copy = useCallback(async (value: string, target?: HTMLElement | null): Promise<CopyOutcome> => {
    const outcome = await copyText(value);
    setCopied(outcome === "copied");
    setManualCopy(outcome === "failed");
    if (outcome === "copied") window.setTimeout(() => setCopied(false), 2000);
    else selectForManualCopy(target);
    return outcome;
  }, []);
  return { copy, copied, manualCopy };
}
