import type { AuthContext } from "./middleware/auth.ts";
import type { RouteEntry } from "./route-registry.ts";
import type { ServerRouteEntriesScope } from "./server-route-entries.ts";

/** The authenticated Memory endpoints (list, add by hand, refresh settings, transfer, edit, delete). */
export function buildMemoryRouteEntries(
  scope: ServerRouteEntriesScope,
): Array<RouteEntry<AuthContext> | false | null | undefined> {
  const {
    wrappedMemoryList,
    wrappedMemoryCreate,
    wrappedMemoryRefreshSettings,
    wrappedMemoryRefreshSettingsUpdate,
    wrappedMemoryTransfer,
    wrappedMemoryUpdate,
    wrappedMemoryDelete,
  } = scope;
  return [
    { id: "memory.list", method: "GET", path: "/memory", access: "auth", handler: wrappedMemoryList },
    { id: "memory.create", method: "POST", path: "/memory", access: "auth", handler: wrappedMemoryCreate },
    {
      id: "memory.refresh-settings.get",
      method: "GET",
      path: "/memory/refresh-settings",
      access: "auth",
      handler: wrappedMemoryRefreshSettings,
    },
    {
      id: "memory.refresh-settings.update",
      method: "PATCH",
      path: "/memory/refresh-settings",
      access: "auth",
      handler: wrappedMemoryRefreshSettingsUpdate,
    },
    {
      id: "memory.transfer",
      method: "POST",
      path: "/memory/transfer",
      access: "auth",
      handler: wrappedMemoryTransfer,
    },
    {
      id: "memory.update",
      method: "PATCH",
      path: "/memory/:memoryId(segment)",
      access: "auth",
      handler: wrappedMemoryUpdate,
    },
    {
      id: "memory.delete",
      method: "DELETE",
      path: "/memory/:memoryId(segment)",
      access: "auth",
      handler: wrappedMemoryDelete,
    },
  ];
}
