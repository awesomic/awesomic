/**
 * Right-rail parity: the rules that decide when the chat's right rail opens
 * and when it offers a Server panel. They live here, away from the page,
 * because the rail, the deep link and the page's own split all depend on them.
 */

import { shouldRenderAppRuntimePanel } from "./app-runtime-access";

/**
 * Whether a chat may offer the Server panel: it needs a project, and that
 * project needs a server it already has. `hasServer` is `null` while the
 * read is in flight, and a chat is not offered a server it has not confirmed.
 */
export function chatOffersServer(projectId: string | null | undefined, hasServer: boolean | null): boolean {
  return Boolean(projectId) && hasServer === true;
}

/**
 * Whether the Server panel has something to show: the chat's project has to be
 * known, and the project's read must not have answered that it has no server.
 * Until the project is known the panel has nothing to read a server from, so
 * the split stays closed — the way the App panel stays closed until it knows
 * the app it would open. A read that failed keeps the panel open, so it can
 * report the failure itself.
 */
export function shouldRenderServerRuntimePanel(
  mode: string,
  projectId: string | null | undefined,
  hasServer: boolean | null,
): projectId is string {
  return mode === "server" && Boolean(projectId) && hasServer !== false;
}

/**
 * Whether the chat's right split opens for this mode. The App panel waits for
 * the app it would show, and the Server panel waits for the chat's project:
 * a split that opened before either was known would show a panel's title over
 * an empty body. The Server panel opens as soon as the project is known — the
 * split only stays closed once the project's read has answered that it has no
 * server. Every other mode opens its panel straight away.
 */
export function shouldOpenSplitPanel({
  mode,
  projectId,
  hasServer,
  showAppPanel,
  existingAppRuntime,
}: {
  mode: string;
  projectId: string | null | undefined;
  hasServer: boolean | null;
  showAppPanel: boolean;
  existingAppRuntime: boolean | null;
}): boolean {
  if (mode === "chat") return false;
  if (mode === "app") return shouldRenderAppRuntimePanel(mode, showAppPanel, existingAppRuntime);
  if (mode === "server") return shouldRenderServerRuntimePanel(mode, projectId, hasServer);
  return true;
}

/**
 * Whether the chat's own rail shows. A tab that shows a panel full-view has
 * no rail: the panel fills the area, and its own header carries the way back
 * to the chat.
 */
export function shouldShowViewToolbar({ hoisting, fullView }: { hoisting: boolean; fullView: boolean }): boolean {
  return !hoisting && !fullView;
}

/**
 * Whether a Server deep link has to close the split instead of showing a
 * panel: the chat has no project, or its project has no server. A chat whose
 * project is still being read keeps the split — the panel reports the failed
 * read itself, and closing it before the read lands would drop a valid link.
 */
export function shouldCloseServerPanel({
  mode,
  projectId,
  hasServer,
  taskMetadataResolved,
}: {
  mode: string;
  projectId: string | null | undefined;
  hasServer: boolean | null;
  taskMetadataResolved: boolean;
}): boolean {
  if (mode !== "server") return false;
  if (hasServer === false) return true;
  return !projectId && taskMetadataResolved;
}
