import { describe, expect, test } from "bun:test";
import {
  hasTurnStartedAppRuntime,
  isAppRuntimeEnabled,
  resolveAppRuntimeRouteMode,
  shouldRenderAppRuntimePanel,
} from "../app-runtime-access";

describe("App runtime access", () => {
  test("keeps the App rail behind the team rollout", () => {
    expect(isAppRuntimeEnabled({ featureFlags: { app_runtime: true } })).toBe(true);
    expect(isAppRuntimeEnabled({ featureFlags: { appRuntime: "true" } })).toBe(true);
    expect(isAppRuntimeEnabled({ featureFlags: { app_runtime: false } })).toBe(false);
    expect(isAppRuntimeEnabled({ featureFlags: { appRuntime: false } })).toBe(false);
    expect(isAppRuntimeEnabled(null)).toBe(false);
  });

  test("waits for status, then closes a flag-off direct route with no existing runtime", () => {
    expect(resolveAppRuntimeRouteMode("app", false, null)).toBe("app");
    expect(shouldRenderAppRuntimePanel("app", false, null)).toBe(false);
    expect(resolveAppRuntimeRouteMode("app", false, false)).toBe("chat");
    expect(shouldRenderAppRuntimePanel("app", false, false)).toBe(false);
    expect(resolveAppRuntimeRouteMode("preview", false, false)).toBe("preview");
  });

  test("preserves a flag-off direct route only for an existing turn-started runtime", () => {
    expect(resolveAppRuntimeRouteMode("app", false, true)).toBe("app");
    expect(shouldRenderAppRuntimePanel("app", false, true)).toBe(true);
  });

  test("renders App when the rollout flag is enabled", () => {
    expect(resolveAppRuntimeRouteMode("app", true, null)).toBe("app");
    expect(shouldRenderAppRuntimePanel("app", true, null)).toBe(true);
    expect(shouldRenderAppRuntimePanel("chat", true, null)).toBe(false);
  });

  test("requires the server's running and started receipt for the existing-runtime keepalive", () => {
    expect(hasTurnStartedAppRuntime({ state: "stopped", startedAt: null })).toBe(false);
    expect(hasTurnStartedAppRuntime({ state: "exited", startedAt: "2026-08-12T00:00:00.000Z" })).toBe(false);
    expect(hasTurnStartedAppRuntime({ state: "running", startedAt: "2026-08-12T00:00:00.000Z" })).toBe(true);
  });
});
