import { useCallback, useEffect, useState } from "react";
import { useLocation } from "react-router-dom";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { isChatV1Enabled } from "../../lib/chat-v1";
import { useAuthStore } from "../../stores/auth-store";
import { parseStoredZone, type SidebarZone, zoneForPath } from "./sidebar-zone";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The switch still works for this visit when storage is refused.
  }
}

/**
 * Which side of the left navigation is open. Opening a page inside a zone opens that zone; a neutral
 * page (settings, docs) keeps the last one. Without chat v1 there is only Tasks, as before.
 *
 * `select` is the switch: it changes the sidebar only and never the page beside it. The page stays
 * until the reader opens something, and only a new page (not a query change on this one) follows its zone.
 */
export function useSidebarZone() {
  const { pathname } = useLocation();
  const enabled = useAuthStore((state) => isChatV1Enabled(state.user));
  const routeZone = zoneForPath(pathname);
  const [zone, setZone] = useState<SidebarZone>(() => routeZone ?? parseStoredZone(read(STORAGE_KEYS.sidebarZone)));

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new page is the trigger; the zone it maps to is read inside.
  useEffect(() => {
    if (!routeZone) return;
    setZone(routeZone);
    write(STORAGE_KEYS.sidebarZone, routeZone);
  }, [pathname]);

  const select = useCallback((next: SidebarZone) => {
    setZone(next);
    write(STORAGE_KEYS.sidebarZone, next);
  }, []);

  return { zone: enabled ? zone : ("tasks" as const), enabled, select };
}
