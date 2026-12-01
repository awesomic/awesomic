import { describe, expect, it, mock } from "bun:test";
import { openAppDeeplink } from "../app-deeplink";

function fakeWindow(withDesktopBridge: boolean) {
  const assign = mock(() => undefined);
  const openUrlInBrowser = mock(() => undefined);
  const win = {
    location: { assign },
    ...(withDesktopBridge ? { todesktop: { contents: { openUrlInBrowser } } } : {}),
  } as unknown as Window;
  return { assign, openUrlInBrowser, win };
}

describe("openAppDeeplink", () => {
  it("admits only Cursor and VS Code schemes", () => {
    for (const url of ["https://vscode.dev/redirect/mcp/install", "javascript:alert(1)", "file:///tmp/key"]) {
      const { assign, win } = fakeWindow(false);
      expect(openAppDeeplink(url, win)).toBe(false);
      expect(assign).not.toHaveBeenCalled();
    }
    for (const url of ["cursor://install", "vscode://mcp/install"]) {
      const { assign, win } = fakeWindow(false);
      expect(openAppDeeplink(url, win)).toBe(true);
      expect(assign).toHaveBeenCalledWith(url);
    }
  });

  it("uses the desktop shell bridge when it exists", () => {
    const { assign, openUrlInBrowser, win } = fakeWindow(true);
    expect(openAppDeeplink("cursor://install", win)).toBe(true);
    expect(openUrlInBrowser).toHaveBeenCalledWith("cursor://install");
    expect(assign).not.toHaveBeenCalled();
  });
});
