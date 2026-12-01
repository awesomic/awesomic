import { useEffect } from "react";
import { looksLikeHttpUrl } from "../lib/url-metadata";

/**
 * Global `paste` listener that fires `onUrl(url)` whenever the user pastes
 * a single HTTP(S) URL onto the page. Ignores pastes into `input` /
 * `textarea` / contentEditable surfaces so the browser's default form
 * behaviour wins there; the canvas paste is only triggered on surface
 * pastes.
 *
 * RELATIVE imports per AGENTS.md § Conditional gotchas.
 */

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  return target.isContentEditable;
}

export function useUrlPaste(onUrl: (url: string) => void, enabled: boolean = true): void {
  useEffect(() => {
    if (!enabled) return;
    const handler = (e: ClipboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const text = e.clipboardData?.getData("text/plain");
      if (!text) return;
      const trimmed = text.trim();
      if (!looksLikeHttpUrl(trimmed)) return;
      e.preventDefault();
      onUrl(trimmed);
    };
    window.addEventListener("paste", handler);
    return () => window.removeEventListener("paste", handler);
  }, [onUrl, enabled]);
}
