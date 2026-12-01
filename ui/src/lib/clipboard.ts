import { writeDesktopClipboardText } from "./desktop-shell";
import { type DownloadNavigatorValue, detectDownloadPlatform } from "./download-apps";

/**
 * The one clipboard write boundary for the UI. Pages, components and hooks call `copyText`
 * instead of `navigator.clipboard`, so every Copy action gets the same fallbacks and reports
 * failure honestly instead of going silent.
 *
 * Paths, in order:
 *   1. Desktop shell: the ToDesktop main-process clipboard. It is the only path that does not
 *      depend on the page's clipboard permission, focus or user activation, which the shell's
 *      Chromium decides and Studio does not control.
 *   2. `navigator.clipboard.writeText`. It is absent on insecure origins and rejects when the
 *      host denies the permission or the click's user activation has run out.
 *   3. `document.execCommand("copy")` on a staged, off-screen textarea.
 * The result is "failed" only when every available path failed; the caller then shows a manual
 * copy hint. Never throws.
 */
export type CopyOutcome = "copied" | "failed";

type StagingElement = {
  value: string;
  style: Record<string, string>;
  setAttribute: (name: string, value: string) => void;
  select: () => void;
  setSelectionRange?: (start: number, end: number) => void;
};

type FocusedElement = {
  closest?: (selector: string) => ContainerElement | null;
  focus?: (options?: { preventScroll?: boolean }) => void;
};

type ContainerElement = {
  appendChild: (node: StagingElement) => unknown;
  removeChild: (node: StagingElement) => unknown;
};

/** The browser surface `copyText` touches. Defaults to the real globals; tests pass fakes. */
export type ClipboardEnvironment = {
  window?: object | undefined;
  navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } } | undefined;
  document?:
    | {
        body: ContainerElement;
        activeElement?: FocusedElement | null;
        createElement: (tagName: "textarea") => StagingElement;
        execCommand?: (command: string) => boolean;
      }
    | undefined;
};

function ambientEnvironment(): ClipboardEnvironment {
  return {
    window: typeof window === "undefined" ? undefined : window,
    navigator: typeof navigator === "undefined" ? undefined : (navigator as ClipboardEnvironment["navigator"]),
    document: typeof document === "undefined" ? undefined : (document as unknown as ClipboardEnvironment["document"]),
  };
}

/**
 * A modal dialog traps focus: a textarea staged on `<body>` is refocused away from before
 * `execCommand` runs, so nothing is selected and nothing is copied. Stage it inside the dialog
 * that holds focus instead, and give focus back afterwards.
 */
const FOCUS_TRAP_SELECTOR = '[role="dialog"],[role="alertdialog"]';

function copyWithSelection(text: string, doc: ClipboardEnvironment["document"]): boolean {
  if (!doc || typeof doc.execCommand !== "function") return false;
  const previousFocus = doc.activeElement ?? null;
  const host = previousFocus?.closest?.(FOCUS_TRAP_SELECTOR) ?? doc.body;
  let textarea: StagingElement | null = null;
  try {
    textarea = doc.createElement("textarea");
    textarea.value = text;
    // readonly keeps a phone keyboard from opening; off-screen instead of display:none,
    // because a hidden node cannot hold a selection.
    textarea.setAttribute("readonly", "");
    textarea.setAttribute("aria-hidden", "true");
    Object.assign(textarea.style, { position: "fixed", top: "0", left: "-9999px", opacity: "0" });
    host.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange?.(0, text.length);
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    if (textarea) {
      try {
        host.removeChild(textarea);
      } catch {
        // Already detached; nothing to clean up.
      }
    }
    previousFocus?.focus?.({ preventScroll: true });
  }
}

export async function copyText(text: string, env: ClipboardEnvironment = ambientEnvironment()): Promise<CopyOutcome> {
  const desktopWrite = writeDesktopClipboardText(text, env.window);
  if (desktopWrite) {
    try {
      await desktopWrite;
      return "copied";
    } catch {
      // An older shell without the clipboard bridge: fall through to the web paths.
    }
  }

  const clipboard = env.navigator?.clipboard;
  if (typeof clipboard?.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return "copied";
    } catch {
      // Permission denied, document not focused, or user activation expired.
    }
  }

  return copyWithSelection(text, env.document) ? "copied" : "failed";
}

/**
 * How to copy by hand on this device, shown when `copyText` fails. Phones and tablets have no
 * copy shortcut; the desktop app also has no right-click menu, so the keyboard is the one path
 * that works on every computer.
 */
export function manualCopyHint(device: DownloadNavigatorValue | null | undefined = globalThis.navigator): string {
  const platform = detectDownloadPlatform(device);
  if (platform === "ios" || platform === "android") return "Press and hold the text, then tap Copy.";
  if (platform === "mac") return "Select the text and press ⌘C.";
  return "Select the text and press Ctrl+C.";
}
