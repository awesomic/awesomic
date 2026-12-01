import { openUrlInDesktopSystemBrowser } from "./desktop-shell";

type DesktopOpenFailureHandler = (error: unknown) => void;

function reportDesktopOpenFailure(error: unknown): void {
  console.error("Failed to open external URL in the system browser", error);
}

function resolveHttpUrl(rawHref: string, currentUrl: string): URL | null {
  try {
    const url = new URL(rawHref, currentUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function resolveExternalHttpUrl(rawHref: string, currentUrl: string): string | null {
  const url = resolveHttpUrl(rawHref, currentUrl);
  if (!url) return null;
  return url.origin === new URL(currentUrl).origin ? null : url.href;
}

export function tryOpenExternalUrlInDesktopApp(
  url: string,
  runtimeWindow: Window = window,
  onFailure: DesktopOpenFailureHandler = reportDesktopOpenFailure,
): boolean {
  const externalUrl = resolveExternalHttpUrl(url, runtimeWindow.location.href);
  if (!externalUrl) return false;

  const operation = openUrlInDesktopSystemBrowser(externalUrl, runtimeWindow);
  if (!operation) return false;
  void operation.catch(onFailure);
  return true;
}

export function openExternalUrl(
  url: string,
  runtimeWindow: Window = window,
  onDesktopFailure: DesktopOpenFailureHandler = reportDesktopOpenFailure,
): boolean {
  const resolvedUrl = resolveHttpUrl(url, runtimeWindow.location.href)?.href;
  if (!resolvedUrl) return false;
  if (tryOpenExternalUrlInDesktopApp(resolvedUrl, runtimeWindow, onDesktopFailure)) return true;
  runtimeWindow.open(resolvedUrl, "_blank", "noopener,noreferrer");
  return true;
}

function clickedAnchor(target: EventTarget | null): HTMLAnchorElement | null {
  if (!target || typeof (target as Element).closest !== "function") return null;
  return (target as Element).closest<HTMLAnchorElement>("a[href]");
}

export function installDesktopExternalLinkHandler(
  runtimeDocument: Document = document,
  runtimeWindow: Window = window,
  onDesktopFailure: DesktopOpenFailureHandler = reportDesktopOpenFailure,
): () => void {
  const handleClick = (event: MouseEvent): void => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const anchor = clickedAnchor(event.target);
    if (!anchor || anchor.hasAttribute("download")) return;

    const externalUrl = resolveExternalHttpUrl(anchor.href, runtimeWindow.location.href);
    if (!externalUrl || !tryOpenExternalUrlInDesktopApp(externalUrl, runtimeWindow, onDesktopFailure)) return;
    event.preventDefault();
  };

  runtimeDocument.addEventListener("click", handleClick);
  return () => runtimeDocument.removeEventListener("click", handleClick);
}
