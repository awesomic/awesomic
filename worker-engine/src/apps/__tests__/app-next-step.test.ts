import { describe, expect, test } from "bun:test";
import { agentAppStatus, appNextStep, formatStoppedAppsNote } from "../app-next-step.ts";

const APPS = "https://studio.example.test/apps";

describe("agentAppStatus", () => {
  test("an active enabled sign-in is connected, a disabled one paused, an expired one needs reconnecting", () => {
    expect(agentAppStatus({ status: "active", enabled: true })).toBe("connected");
    expect(agentAppStatus({ status: "active", enabled: false })).toBe("paused");
    expect(agentAppStatus({ status: "expired", enabled: true })).toBe("needs_reconnect");
    expect(agentAppStatus({ status: "expired", enabled: false })).toBe("needs_reconnect");
  });

  test("a status the app's page has no button for is no sign-in at all", () => {
    for (const status of ["unsupported", "pending", "revoked", "failed"] as const) {
      expect(agentAppStatus({ status, enabled: true })).toBeNull();
    }
  });
});

describe("appNextStep", () => {
  test("names the one step for the app's real state and links that app's own page", () => {
    const ga = { name: "Google Analytics", toolkit: "google_analytics" };
    expect(appNextStep({ ...ga, status: "paused" }, APPS)).toBe(
      "Google Analytics is paused: the user can resume it at https://studio.example.test/apps/google_analytics",
    );
    expect(appNextStep({ ...ga, status: "needs_reconnect" }, APPS)).toBe(
      "The Google Analytics sign-in expired: the user can reconnect it at https://studio.example.test/apps/google_analytics",
    );
    expect(appNextStep({ ...ga, status: null }, APPS)).toBe(
      "The user has not connected Google Analytics: they can connect it at https://studio.example.test/apps/google_analytics",
    );
  });

  test("a toolkit is one path segment in the link", () => {
    expect(appNextStep({ name: "Odd", toolkit: "a/b c", status: null }, `${APPS}/`)).toContain(
      "https://studio.example.test/apps/a%2Fb%20c",
    );
  });
});

describe("formatStoppedAppsNote", () => {
  test("lists every stopped app with its own step, and Remove only as the fallback", () => {
    const note = formatStoppedAppsNote(
      [
        { name: "Google Analytics", toolkit: "google_analytics", status: "paused" },
        { name: "Gmail", toolkit: "gmail", status: "needs_reconnect" },
      ],
      APPS,
    );
    expect(note).toContain("resume it at https://studio.example.test/apps/google_analytics");
    expect(note).toContain(
      "The Gmail sign-in expired: the user can reconnect it at https://studio.example.test/apps/gmail",
    );
    expect(note).toContain("lead with that exact step; only if it does not work, they can Remove the app");
  });

  test("nothing stopped writes nothing", () => {
    expect(formatStoppedAppsNote([], APPS)).toBe("");
  });
});
