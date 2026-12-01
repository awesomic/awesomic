import { describe, expect, test } from "bun:test";
import { resolveAppSurface } from "../app-surface";

describe("resolveAppSurface", () => {
  test("the desktop shell wins over the device it runs on", () => {
    expect(resolveAppSurface({ desktopApp: true, nativeShell: false, devicePlatform: "mac" })).toBe("desktop-app");
    expect(resolveAppSurface({ desktopApp: true, nativeShell: false, devicePlatform: "windows" })).toBe("desktop-app");
  });

  test("the native shell splits iOS and Android by device", () => {
    expect(resolveAppSurface({ desktopApp: false, nativeShell: true, devicePlatform: "ios" })).toBe("ios-app");
    expect(resolveAppSurface({ desktopApp: false, nativeShell: true, devicePlatform: "android" })).toBe("android-app");
    expect(resolveAppSurface({ desktopApp: false, nativeShell: true, devicePlatform: null })).toBe("ios-app");
  });

  test("a browser is web, phone browsers included", () => {
    expect(resolveAppSurface({ desktopApp: false, nativeShell: false, devicePlatform: "mac" })).toBe("web");
    expect(resolveAppSurface({ desktopApp: false, nativeShell: false, devicePlatform: "ios" })).toBe("web");
    expect(resolveAppSurface({ desktopApp: false, nativeShell: false, devicePlatform: "android" })).toBe("web");
    expect(resolveAppSurface({ desktopApp: false, nativeShell: false, devicePlatform: null })).toBe("web");
  });
});
