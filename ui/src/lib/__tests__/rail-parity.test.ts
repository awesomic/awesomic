import { describe, expect, test } from "bun:test";
import { chatOffersServer, shouldCloseServerPanel, shouldOpenSplitPanel, shouldShowViewToolbar } from "../rail-parity";

describe("chatOffersServer", () => {
  test("offers the Server panel only for a project that has one", () => {
    expect(chatOffersServer("p1", true)).toBe(true);
    expect(chatOffersServer("p1", false)).toBe(false);
    expect(chatOffersServer(null, true)).toBe(false);
    expect(chatOffersServer(undefined, true)).toBe(false);
  });

  test("does not offer it while the server read is still in flight", () => {
    expect(chatOffersServer("p1", null)).toBe(false);
  });
});

describe("shouldOpenSplitPanel", () => {
  const split = {
    projectId: "p1" as string | null,
    hasServer: null as boolean | null,
    showAppPanel: false,
    existingAppRuntime: null as boolean | null,
  };

  test("the chat itself never opens a split", () => {
    expect(shouldOpenSplitPanel({ ...split, mode: "chat" })).toBe(false);
  });

  test("the Server panel waits for the chat's project", () => {
    expect(shouldOpenSplitPanel({ ...split, mode: "server" })).toBe(true);
    expect(shouldOpenSplitPanel({ ...split, mode: "server", projectId: null })).toBe(false);
  });

  test("the Server split closes once the project's read answers that it has no server", () => {
    expect(shouldOpenSplitPanel({ ...split, mode: "server", hasServer: true })).toBe(true);
    expect(shouldOpenSplitPanel({ ...split, mode: "server", hasServer: false })).toBe(false);
  });

  test("the App panel waits for the app it would show", () => {
    expect(shouldOpenSplitPanel({ ...split, mode: "app", showAppPanel: true })).toBe(true);
    expect(shouldOpenSplitPanel({ ...split, mode: "app" })).toBe(false);
    expect(shouldOpenSplitPanel({ ...split, mode: "app", existingAppRuntime: true })).toBe(true);
  });

  test("every other mode opens its panel", () => {
    for (const mode of ["preview", "files", "skills", "settings", "video"]) {
      expect(shouldOpenSplitPanel({ ...split, mode })).toBe(true);
    }
  });
});

describe("shouldShowViewToolbar", () => {
  test("shows the rail beside the chat", () => {
    expect(shouldShowViewToolbar({ hoisting: false, fullView: false })).toBe(true);
  });

  test("keeps the rail out of a tab that shows a panel full-view", () => {
    expect(shouldShowViewToolbar({ hoisting: false, fullView: true })).toBe(false);
  });

  test("shows no rail while the page is hoisted into a pane", () => {
    expect(shouldShowViewToolbar({ hoisting: true, fullView: false })).toBe(false);
  });
});

describe("shouldCloseServerPanel", () => {
  test("leaves every other panel alone", () => {
    expect(
      shouldCloseServerPanel({ mode: "chat", projectId: null, hasServer: false, taskMetadataResolved: true }),
    ).toBe(false);
    expect(
      shouldCloseServerPanel({ mode: "skills", projectId: "p1", hasServer: false, taskMetadataResolved: true }),
    ).toBe(false);
  });

  test("closes a Server deep link when the project has no server", () => {
    expect(
      shouldCloseServerPanel({ mode: "server", projectId: "p1", hasServer: false, taskMetadataResolved: true }),
    ).toBe(true);
  });

  test("closes a Server deep link in a chat with no project", () => {
    expect(
      shouldCloseServerPanel({ mode: "server", projectId: null, hasServer: null, taskMetadataResolved: true }),
    ).toBe(true);
  });

  test("waits for the chat before ruling out its project", () => {
    expect(
      shouldCloseServerPanel({ mode: "server", projectId: null, hasServer: null, taskMetadataResolved: false }),
    ).toBe(false);
  });

  test("keeps the panel open while the server read is in flight", () => {
    expect(
      shouldCloseServerPanel({ mode: "server", projectId: "p1", hasServer: null, taskMetadataResolved: true }),
    ).toBe(false);
  });

  test("keeps the panel open for a project that has a server", () => {
    expect(
      shouldCloseServerPanel({ mode: "server", projectId: "p1", hasServer: true, taskMetadataResolved: true }),
    ).toBe(false);
  });
});
