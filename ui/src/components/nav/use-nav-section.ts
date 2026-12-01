import { useCallback, useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { useAuthStore } from "../../stores/auth-store";
import { routeSectionForLocation } from "./route-section";
import type { NavSectionId } from "./section-for-path";
import { sectionForPath } from "./section-for-path";
import { isNavSectionId, navTarget, resolveActiveSection, visibleNavSections } from "./sections";

function readStored(storage: "localStorage" | "sessionStorage", key: string): string | null {
  try {
    return window[storage].getItem(key);
  } catch {
    return null;
  }
}
function writeStored(storage: "localStorage" | "sessionStorage", key: string, value: string): void {
  try {
    window[storage].setItem(key, value);
  } catch {
    // Switching still works for this visit when storage is refused.
  }
}

const lastRouteKey = (id: NavSectionId) => `${STORAGE_KEYS.navLastRoute}:${id}`;

/** The page to open when the rail item for `id` is clicked: where the reader last was in it, else its home. */
export function readNavTarget(id: NavSectionId): string {
  return navTarget(id, readStored("sessionStorage", lastRouteKey(id)));
}

/**
 * The section the rail and panel show. The route decides; a neutral page (profile, showcase) keeps the
 * section that was open. Every page open inside a section is remembered for this tab, so the rail item
 * brings the reader back to it.
 *
 * "New task" still lives at `/explore`, which belongs to Explore. The button sends `newTask` state, and
 * until New task has a route of its own that state keeps the Tasks section open.
 *
 * A panel row can ask to keep its section for a page that belongs elsewhere (`keepSectionState`), and a chat
 * page keeps Projects open when it was open (`routeSectionFor`).
 */
export function useNavSection() {
  const { pathname, search, state } = useLocation();
  const role = useAuthStore((s) => s.user?.role);
  const chatV1 = useAuthStore((s) => isChatV1Enabled(s.user));
  const ctx = useMemo(() => ({ role, chatV1 }), [role, chatV1]);

  const pathSection = sectionForPath(pathname);
  const [stored, setStored] = useState<NavSectionId | null>(() => {
    const raw = readStored("localStorage", STORAGE_KEYS.navSection);
    return isNavSectionId(raw) ? raw : null;
  });
  const routeSection = routeSectionForLocation(pathname, state, stored, search);
  const section = resolveActiveSection(routeSection, stored, ctx);

  useEffect(() => {
    if (!routeSection) return;
    setStored(routeSection);
    writeStored("localStorage", STORAGE_KEYS.navSection, routeSection);
    // A page kept under another section is not that section's own page, so it is not what its rail item returns to.
    if (routeSection === pathSection) writeStored("sessionStorage", lastRouteKey(routeSection), `${pathname}${search}`);
  }, [routeSection, pathSection, pathname, search]);

  const sections = useMemo(() => visibleNavSections(ctx), [ctx]);
  const target = useCallback((id: NavSectionId) => readNavTarget(id), []);

  return { section, sections, target };
}
