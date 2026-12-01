import { describe, expect, it } from "bun:test";
import { siteSettingsTabFromParam, withSiteSettingsTab } from "../project-settings-tab";

describe("project settings sub-tab URL mapping", () => {
  it("opens the tab a known value names", () => {
    expect(siteSettingsTabFromParam("general")).toBe("general");
    expect(siteSettingsTabFromParam("publishing")).toBe("publishing");
    expect(siteSettingsTabFromParam("domains")).toBe("domains");
    expect(siteSettingsTabFromParam("keychain")).toBe("keychain");
    expect(siteSettingsTabFromParam("connected")).toBe("connected");
  });

  it("treats an absent or unknown value as the General tab", () => {
    expect(siteSettingsTabFromParam(null)).toBe("general");
    expect(siteSettingsTabFromParam(undefined)).toBe("general");
    expect(siteSettingsTabFromParam("")).toBe("general");
    expect(siteSettingsTabFromParam("nonsense")).toBe("general");
    // Guard against a prototype key leaking through as a tab.
    expect(siteSettingsTabFromParam("toString")).toBe("general");
  });

  it("sets ?tab for a named tab, clears it for General, and keeps other params", () => {
    const start = new URLSearchParams("session=s1&view=settings&tab=domains&add=OPENAI_KEY");

    const keychain = withSiteSettingsTab(start, "keychain");
    expect(keychain.get("tab")).toBe("keychain");
    expect(keychain.get("session")).toBe("s1");
    expect(keychain.get("view")).toBe("settings");
    expect(keychain.get("add")).toBe("OPENAI_KEY");

    const general = withSiteSettingsTab(start, "general");
    expect(general.has("tab")).toBe(false);
    expect(general.toString()).toBe("session=s1&view=settings&add=OPENAI_KEY");

    // The input is not mutated.
    expect(start.get("tab")).toBe("domains");
  });
});
