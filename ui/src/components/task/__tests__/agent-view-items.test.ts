import { describe, expect, test } from "bun:test";
import { agentPanelTitle, resolveAgentViewPanelItems, resolveHumanTaskViewPanelItems } from "../agent-view-items";

describe("agentPanelTitle", () => {
  test("maps panel modes to their titles and falls back to Preview", () => {
    const cases = [
      ["chats", "Chats"],
      ["files", "Files"],
      ["app", "App"],
      ["server", "Server"],
      ["settings", "Settings"],
      ["skills", "Skills"],
      ["video", "Agent Canvas"],
      ["preview", "Preview"],
      ["canvas", "Preview"],
    ] as const;

    for (const [mode, title] of cases) {
      expect(agentPanelTitle(mode)).toBe(title);
    }
  });
});

describe("resolveAgentViewPanelItems", () => {
  test("keeps every launcher in rail order when all optional panels are visible", () => {
    const items = resolveAgentViewPanelItems({
      showApp: true,
      showServer: true,
      showVideo: true,
      showSettings: true,
    });
    expect(items.map((item) => item.mode)).toEqual([
      "files",
      "preview",
      "app",
      "server",
      "video",
      "settings",
      "skills",
    ]);
  });

  test("always keeps files, preview, and skills when every optional panel is hidden", () => {
    const items = resolveAgentViewPanelItems({
      showApp: false,
      showServer: false,
      showVideo: false,
      showSettings: false,
    });
    expect(items.map((item) => item.mode)).toEqual(["files", "preview", "skills"]);
  });

  test("drops only the app launcher when showApp is false", () => {
    const items = resolveAgentViewPanelItems({
      showApp: false,
      showServer: true,
      showVideo: true,
      showSettings: true,
    });
    expect(items.map((item) => item.mode)).toEqual(["files", "preview", "server", "video", "settings", "skills"]);
  });

  test("drops only the server launcher when showServer is false", () => {
    const items = resolveAgentViewPanelItems({
      showApp: true,
      showServer: false,
      showVideo: true,
      showSettings: true,
    });
    expect(items.map((item) => item.mode)).toEqual(["files", "preview", "app", "video", "settings", "skills"]);
  });

  test("drops only the video launcher when showVideo is false", () => {
    const items = resolveAgentViewPanelItems({
      showApp: true,
      showServer: true,
      showVideo: false,
      showSettings: true,
    });
    expect(items.map((item) => item.mode)).toEqual(["files", "preview", "app", "server", "settings", "skills"]);
  });

  test("drops only the settings launcher when showSettings is false", () => {
    const items = resolveAgentViewPanelItems({
      showApp: true,
      showServer: true,
      showVideo: true,
      showSettings: false,
    });
    expect(items.map((item) => item.mode)).toEqual(["files", "preview", "app", "server", "video", "skills"]);
  });

  test("gives every launcher a label and an icon", () => {
    for (const item of resolveAgentViewPanelItems({
      showApp: true,
      showServer: true,
      showVideo: true,
      showSettings: true,
    })) {
      expect(item.label.length).toBeGreaterThan(0);
      expect(item.icon).toBeDefined();
    }
  });
});

describe("resolveHumanTaskViewPanelItems", () => {
  test("exposes only Talent and Files in native task order", () => {
    const items = resolveHumanTaskViewPanelItems();
    expect(items.map((item) => item.mode)).toEqual(["talent", "files"]);
    expect(items.every((item) => item.label.length > 0 && item.icon)).toBe(true);
  });
});
