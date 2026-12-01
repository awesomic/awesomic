import { browserTabPath, parseBrowserTabPath } from "../lib/browser-contract";
import { admitExternalLinkUrl } from "../lib/external-link-url";
import type { TabDescriptor, TabKind, TabTarget } from "./tabs-store";

/** What a tab may be, checked where a tab comes in: from a saved window, or from a caller opening one. */

const TAB_KINDS: readonly TabKind[] = ["chat", "file", "preview", "link", "browser"];
const isTabKind = (value: unknown): value is TabKind =>
  typeof value === "string" && TAB_KINDS.includes(value as TabKind);

export function validTab(value: unknown): value is TabDescriptor {
  if (!value || typeof value !== "object") return false;
  const tab = value as Partial<TabDescriptor>;
  if (typeof tab.id !== "string" || tab.id.length === 0 || !isTabKind(tab.kind)) return false;
  if (typeof tab.path !== "string" || tab.path.length === 0) return false;
  if (tab.title !== undefined && typeof tab.title !== "string") return false;
  if (tab.openedFrom !== undefined && typeof tab.openedFrom !== "string") return false;
  if (tab.kind === "link") {
    const query = new URLSearchParams(tab.path.split("?")[1] ?? "");
    const rawUrl = query.get("url");
    if (!rawUrl || !admitExternalLinkUrl(rawUrl)) return false;
  }
  if (tab.kind === "browser" && !isBrowserTabPath(tab.path)) return false;
  return true;
}

/** A browser tab's address is exactly `/projects/<uuid>/browser/<uuid>` — no query, no other shape. */
function isBrowserTabPath(path: string): boolean {
  const parsed = parseBrowserTabPath(path);
  return parsed !== null && browserTabPath(parsed.projectId, parsed.tabId) === path;
}

export function fallbackTabTitle(kind: TabKind, path: string): string {
  if (kind === "browser") return "New tab";
  if (kind === "link") {
    try {
      const raw = new URLSearchParams(path.split("?")[1] ?? "").get("url");
      return raw ? new URL(raw).host : "Link";
    } catch {
      return "Link";
    }
  }
  const pathname = path.split("?")[0] ?? path;
  return pathname.split("/").filter(Boolean).pop() || (kind === "chat" ? "Chat" : "Studio");
}

export function normalizeTabTarget(tab: TabTarget): Omit<TabDescriptor, "id"> | null {
  if (!tab.path || !isTabKind(tab.kind)) return null;
  if (tab.kind === "link") {
    const rawUrl = new URLSearchParams(tab.path.split("?")[1] ?? "").get("url");
    if (!rawUrl || !admitExternalLinkUrl(rawUrl)) return null;
  }
  if (tab.kind === "browser" && !isBrowserTabPath(tab.path)) return null;
  return {
    kind: tab.kind,
    path: tab.path,
    title: tab.title?.trim() || fallbackTabTitle(tab.kind, tab.path),
    ...(tab.openedFrom ? { openedFrom: tab.openedFrom } : {}),
  };
}
