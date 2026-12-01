/**
 * ToDesktop injects a `todesktop` global into every page of the desktop app.
 * The iOS shell handshake lives separately in runtime-platform.ts.
 */
export function isDesktopApp(win: object | undefined = globalThis.window): boolean {
  return win !== undefined && "todesktop" in win;
}

/**
 * macOS is the only desktop shell with traffic lights inside the web content.
 * Keep that clearance off Windows and Linux, where it becomes unexplained
 * empty space in the title bar.
 */
export function isMacDesktopApp(
  win: object | undefined = globalThis.window,
  platform: string | undefined = globalThis.navigator?.platform,
): boolean {
  return isDesktopApp(win) && platform?.toLowerCase().startsWith("mac") === true;
}

/**
 * Width macOS reserves at the top-left of the web content for the window's
 * traffic lights. Every surface that draws its own chrome at the top of the
 * window owes this much left clearance, or the OS circles land on it.
 * Single owner of the number: consumers read it, they do not re-inline it.
 */
export const MAC_TRAFFIC_LIGHT_CLEARANCE_PX = 110;

const DESKTOP_FULLSCREEN_ENTER_EVENT = "window.enter-full-screen";
const DESKTOP_FULLSCREEN_LEAVE_EVENT = "window.leave-full-screen";
const DESKTOP_FULLSCREEN_ENTER_LISTENER_ID = "studio.desktop-fullscreen.enter";
const DESKTOP_FULLSCREEN_LEAVE_LISTENER_ID = "studio.desktop-fullscreen.leave";

interface ToDesktopWindowBridge {
  isFullscreen?: () => Promise<boolean>;
}

interface ToDesktopContentsBridge {
  openUrlInBrowser?: (url: string) => unknown;
}

/** The message `@todesktop/client-core` (1.20.0) `object.on` sends to subscribe to a Builder custom event. */
interface ToDesktopObjectStoreOnMessage {
  action: "on";
  payload: { event: string; onMessage: (event: string) => void };
}

interface ToDesktopBridge {
  window?: ToDesktopWindowBridge;
  contents?: ToDesktopContentsBridge;
  invoke?: (options: unknown) => unknown;
  objectStore?: (message: ToDesktopObjectStoreOnMessage) => unknown;
  on?: (event: string, listener: () => void, eventId: string) => void;
  off?: (event: string, listener: () => void, eventId: string) => void;
}

/**
 * The message `@todesktop/client-core` (1.20.0) sends through `invoke`, e.g. for `clipboard.writeText`.
 * The shell's main process only checks the major `invoke.version` and that the command is on its
 * renderer allowlist, so the package version is informational.
 */
function desktopInvokeCommand(namespace: string, method: string, args: unknown[]) {
  return {
    metadata: { package: { name: "client-core", version: "1.20.0" }, invoke: { version: "1.0.0" } },
    payload: { command: { namespace, method, args } },
  };
}

function getToDesktopBridge(win: object | undefined): ToDesktopBridge | null {
  if (!isDesktopApp(win)) return null;
  const bridge = (win as { todesktop?: unknown }).todesktop;
  return bridge !== null && typeof bridge === "object" ? (bridge as ToDesktopBridge) : null;
}

/** Reads native fullscreen state from the legacy bridge injected by ToDesktop Builder. */
export async function readDesktopFullscreen(win: object | undefined = globalThis.window): Promise<boolean> {
  const nativeWindow = getToDesktopBridge(win)?.window;
  if (typeof nativeWindow?.isFullscreen !== "function") return false;
  return nativeWindow.isFullscreen();
}

/** Opens a URL through the system-browser API injected by ToDesktop Builder. */
export function openUrlInDesktopSystemBrowser(
  url: string,
  win: object | undefined = globalThis.window,
): Promise<void> | null {
  const contents = getToDesktopBridge(win)?.contents;
  if (typeof contents?.openUrlInBrowser !== "function") return null;

  try {
    return Promise.resolve(contents.openUrlInBrowser(url)).then(() => undefined);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Writes plain text to the OS clipboard through the shell's main process. Unlike
 * `navigator.clipboard`, this path does not depend on the page's clipboard permission, focus or
 * user activation. Returns null outside the desktop shell or when the bridge has no `invoke`.
 */
export function writeDesktopClipboardText(
  text: string,
  win: object | undefined = globalThis.window,
): Promise<void> | null {
  const bridge = getToDesktopBridge(win);
  if (typeof bridge?.invoke !== "function") return null;

  try {
    return Promise.resolve(bridge.invoke(desktopInvokeCommand("clipboard", "writeText", [text]))).then(() => undefined);
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Subscribes to the exact event names emitted by the current ToDesktop Builder preload. */
export function subscribeDesktopFullscreen(
  onChange: (fullscreen: boolean) => void,
  win: object | undefined = globalThis.window,
): () => void {
  const bridge = getToDesktopBridge(win);
  if (typeof bridge?.on !== "function" || typeof bridge.off !== "function") return () => undefined;

  const handleEnter = () => onChange(true);
  const handleLeave = () => onChange(false);
  bridge.on(DESKTOP_FULLSCREEN_ENTER_EVENT, handleEnter, DESKTOP_FULLSCREEN_ENTER_LISTENER_ID);
  bridge.on(DESKTOP_FULLSCREEN_LEAVE_EVENT, handleLeave, DESKTOP_FULLSCREEN_LEAVE_LISTENER_ID);

  return () => {
    bridge.off?.(DESKTOP_FULLSCREEN_ENTER_EVENT, handleEnter, DESKTOP_FULLSCREEN_ENTER_LISTENER_ID);
    bridge.off?.(DESKTOP_FULLSCREEN_LEAVE_EVENT, handleLeave, DESKTOP_FULLSCREEN_LEAVE_LISTENER_ID);
  };
}

/**
 * Brings the page's own window forward, as client-core's `nativeWindow.show()` and `focus()` do
 * without a window ref. Best effort: a shell whose main process refuses these commands leaves the
 * window where it is.
 */
export function bringDesktopWindowForward(win: object | undefined = globalThis.window): void {
  const bridge = getToDesktopBridge(win);
  if (typeof bridge?.invoke !== "function") return;
  for (const method of ["show", "focus"]) {
    try {
      void Promise.resolve(bridge.invoke(desktopInvokeCommand("BrowserWindow", method, []))).catch(() => undefined);
    } catch {
      // A synchronous refusal is as harmless as a rejected one.
    }
  }
}

/**
 * Subscribes to a custom event fired by a ToDesktop Builder action ("Trigger custom javascript
 * event"). Sends the same message as client-core's `object.on`, the API ToDesktop documents for
 * Builder custom events; the shell resolves it to an unsubscribe function. Outside the shell, or on
 * a shell without the bridge, this is a no-op.
 */
export function subscribeDesktopBuilderEvent(
  event: string,
  onEvent: () => void,
  win: object | undefined = globalThis.window,
): () => void {
  const bridge = getToDesktopBridge(win);
  if (typeof bridge?.objectStore !== "function") return () => undefined;

  const reportFailure = (error: unknown) => {
    console.warn(`Couldn't subscribe to the desktop "${event}" event`, error);
    return undefined;
  };
  let subscription: Promise<unknown>;
  try {
    const message = { action: "on" as const, payload: { event, onMessage: () => onEvent() } };
    subscription = Promise.resolve(bridge.objectStore(message)).catch(reportFailure);
  } catch (error) {
    subscription = Promise.resolve(reportFailure(error));
  }

  let unsubscribed = false;
  return () => {
    if (unsubscribed) return;
    unsubscribed = true;
    void subscription
      .then((unsubscribe) => (typeof unsubscribe === "function" ? unsubscribe() : undefined))
      .catch(() => undefined);
  };
}
