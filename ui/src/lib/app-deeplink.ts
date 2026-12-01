import { openUrlInDesktopSystemBrowser } from "./desktop-shell";

export function openAppDeeplink(url: string, win: Window = window): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "cursor:" && parsed.protocol !== "vscode:") return false;
  const opened = openUrlInDesktopSystemBrowser(url, win);
  if (opened) {
    void opened.catch(() => win.location.assign(url));
    return true;
  }
  win.location.assign(url);
  return true;
}
