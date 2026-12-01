import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AGENT_V2_SESSION_PARAM,
  buildAgentV2RouteSearchParams,
  readAgentV2RouteState,
  videoRouteTargetFromState,
} from "../agent-v2-route-state";
import { setVideoStudioEnabledForTests } from "../video-studio-availability";
import { buildVideoStudioAgentCanvasHref } from "../video-studio-handoff";

beforeAll(() => setVideoStudioEnabledForTests(true));
afterAll(() => setVideoStudioEnabledForTests(null));

describe("agent v2 route state while the video views are hidden", () => {
  test("a hand-typed ?view=video falls back to the chat", () => {
    setVideoStudioEnabledForTests(null);
    try {
      const state = readAgentV2RouteState(new URLSearchParams("view=video&video=v1"));
      expect(state.mode).toBe("chat");
      expect(state.videoProjectId).toBeNull();
    } finally {
      setVideoStudioEnabledForTests(true);
    }
  });
});

describe("agent v2 route state", () => {
  test("pins the session query parameter shared by route producers and consumers", () => {
    expect(AGENT_V2_SESSION_PARAM).toBe("session");
  });

  test("defaults to chat when no view or file is present", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1"))).toEqual({
      layout: "split",
      mode: "chat",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });
  });

  test("parses the files view mode", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1&view=files"))).toEqual({
      layout: "split",
      mode: "files",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });
  });

  test("parses the settings view mode", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1&view=settings"))).toEqual({
      layout: "split",
      mode: "settings",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });
  });

  test("builds the settings view query while preserving the session", () => {
    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), { mode: "settings" });
    expect(next.toString()).toBe("session=s1&view=settings");
  });

  test("parses and builds the skills view mode", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1&view=skills"))).toEqual({
      layout: "split",
      mode: "skills",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });

    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1&video=v1&shot=s2"), {
      mode: "skills",
    });
    expect(next.toString()).toBe("session=s1&view=skills");
  });

  test("parses and builds the server view mode", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1&view=server"))).toEqual({
      layout: "split",
      mode: "server",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });

    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), { mode: "server" });
    expect(next.toString()).toBe("session=s1&view=server");
  });

  test("parses and builds the chats view mode", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1&view=chats"))).toEqual({
      layout: "split",
      mode: "chats",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });

    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), { mode: "chats" });
    expect(next.toString()).toBe("session=s1&view=chats");
  });

  test("builds the files view query while preserving the session", () => {
    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), { mode: "files" });
    expect(next.toString()).toBe("session=s1&view=files");
  });

  test("parses and builds the app runtime view", () => {
    expect(readAgentV2RouteState(new URLSearchParams("session=s1&view=app"))).toEqual({
      layout: "split",
      mode: "app",
      filePath: null,
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });
    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), { mode: "app" });
    expect(next.toString()).toBe("session=s1&view=app");
  });

  test("carries a full-view layout only for a panel route", () => {
    expect(readAgentV2RouteState(new URLSearchParams("view=preview&file=index.html&layout=full")).layout).toBe("full");
    expect(readAgentV2RouteState(new URLSearchParams("view=files&layout=full")).layout).toBe("full");
    // A chat has no panel to expand, so the parameter cannot make it full.
    expect(readAgentV2RouteState(new URLSearchParams("layout=full")).layout).toBe("split");
    expect(readAgentV2RouteState(new URLSearchParams("view=preview&layout=wide")).layout).toBe("split");
    // Every view of the chat can be a tab of its own; the project's chat list cannot.
    expect(readAgentV2RouteState(new URLSearchParams("view=video&layout=full")).layout).toBe("full");
    expect(readAgentV2RouteState(new URLSearchParams("view=settings&layout=full")).layout).toBe("full");
    expect(readAgentV2RouteState(new URLSearchParams("view=app&layout=full")).layout).toBe("full");
    expect(readAgentV2RouteState(new URLSearchParams("view=chats&layout=full")).layout).toBe("split");
    expect(readAgentV2RouteState(new URLSearchParams("view=canvas&layout=full")).layout).toBe("split");

    const expanded = buildAgentV2RouteSearchParams(new URLSearchParams("view=preview&file=index.html"), {
      layout: "full",
    });
    expect(expanded.get("layout")).toBe("full");
    expect(buildAgentV2RouteSearchParams(expanded, { mode: "chat", filePath: null }).get("layout")).toBeNull();
    expect(buildAgentV2RouteSearchParams(expanded, { mode: "video", filePath: null }).get("layout")).toBe("full");
    expect(buildAgentV2RouteSearchParams(expanded, { mode: "chats", filePath: null }).get("layout")).toBeNull();
  });

  test("parses and builds the video studio view target", () => {
    expect(
      readAgentV2RouteState(
        new URLSearchParams("session=s1&view=video&video=v1&shot=s2&node_type=video_generation&asset=a3"),
      ),
    ).toEqual({
      layout: "split",
      mode: "video",
      filePath: null,
      folderPath: null,
      videoProjectId: "v1",
      videoShotId: "s2",
      videoNodeType: "video_generation",
      videoAssetId: "a3",
    });

    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), {
      mode: "video",
      videoProjectId: "v1",
      videoShotId: "s2",
      videoNodeType: "video_generation",
      videoAssetId: "a3",
    });

    expect(next.toString()).toBe("session=s1&view=video&video=v1&shot=s2&node_type=video_generation&asset=a3");
  });

  test("drops an unknown node_type token (API is the authoritative validator)", () => {
    const state = readAgentV2RouteState(new URLSearchParams("session=s1&view=video&video=v1&node_type=bogus"));
    expect(state.videoNodeType).toBeNull();
  });

  test("clears node_type when the shot selection is cleared", () => {
    const next = buildAgentV2RouteSearchParams(
      new URLSearchParams("session=s1&view=video&video=v1&shot=s2&node_type=clip_sequence"),
      { mode: "video", videoShotId: null, videoNodeType: null },
    );
    expect(next.get("node_type")).toBeNull();
    expect(next.get("shot")).toBeNull();
    expect(next.get("video")).toBe("v1");
  });

  test("file selection implies preview mode", () => {
    expect(readAgentV2RouteState(new URLSearchParams("file=slides%2Fslide-01%2Findex.html"))).toEqual({
      layout: "split",
      mode: "preview",
      filePath: "slides/slide-01/index.html",
      folderPath: null,
      videoProjectId: null,
      videoShotId: null,
      videoNodeType: null,
      videoAssetId: null,
    });
  });

  test("updates file route while preserving unrelated query params", () => {
    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1&foo=bar"), {
      mode: "preview",
      filePath: "index.html",
    });

    expect(next.toString()).toBe("session=s1&foo=bar&view=preview&file=index.html");
  });

  test("chat mode clears preview state without dropping the session", () => {
    const next = buildAgentV2RouteSearchParams(
      new URLSearchParams("session=s1&view=preview&file=index.html&video=v1&shot=s2&asset=a3"),
      {
        mode: "chat",
        filePath: null,
      },
    );

    expect(next.toString()).toBe("session=s1");
  });

  test("preview files override and clear video target state", () => {
    const next = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1&view=video&video=v1&shot=s2"), {
      mode: "preview",
      filePath: "index.html",
    });

    expect(next.toString()).toBe("session=s1&view=preview&file=index.html");
  });

  test("a launcher target survives close and reopens the exact Agent Canvas from local task state", () => {
    const launchedHref = buildVideoStudioAgentCanvasHref("task-1", "video-1");
    const launched = readAgentV2RouteState(new URLSearchParams(launchedHref.split("?")[1]));
    const retainedTarget = videoRouteTargetFromState(launched);
    expect(retainedTarget?.videoProjectId).toBe("video-1");

    const closed = buildAgentV2RouteSearchParams(new URLSearchParams(launchedHref.split("?")[1]), {
      mode: "chat",
      filePath: null,
    });
    expect(readAgentV2RouteState(closed).videoProjectId).toBeNull();

    const reopened = buildAgentV2RouteSearchParams(closed, { mode: "video", ...retainedTarget });
    expect(readAgentV2RouteState(reopened)).toMatchObject({ mode: "video", videoProjectId: "video-1" });
  });

  test("keeps the open Files folder in the address, and only in the Files view", () => {
    const opened = buildAgentV2RouteSearchParams(new URLSearchParams("view=files"), {
      mode: "files",
      folderPath: "Awesomic Supernova - Final/exports",
    });
    expect(opened.get("folder")).toBe("Awesomic Supernova - Final/exports");
    expect(readAgentV2RouteState(opened)).toMatchObject({
      mode: "files",
      folderPath: "Awesomic Supernova - Final/exports",
    });

    const root = buildAgentV2RouteSearchParams(opened, { mode: "files", folderPath: null });
    expect(root.has("folder")).toBe(false);

    const preview = buildAgentV2RouteSearchParams(opened, { mode: "preview", filePath: "index.html" });
    expect(preview.has("folder")).toBe(false);
    expect(readAgentV2RouteState(new URLSearchParams("view=chat&folder=Brand")).folderPath).toBeNull();
  });
});

describe("the Settings view's sub-tab", () => {
  test("a write can preselect it, and only the Settings view carries it", () => {
    const settings = buildAgentV2RouteSearchParams(new URLSearchParams("session=s1"), {
      mode: "settings",
      filePath: null,
      settingsTab: "publishing",
    });
    expect(settings.get("view")).toBe("settings");
    expect(settings.get("tab")).toBe("publishing");
    expect(settings.get("session")).toBe("s1");
    const chat = buildAgentV2RouteSearchParams(settings, { mode: "chat", filePath: null });
    expect(chat.has("tab")).toBe(false);
    const files = buildAgentV2RouteSearchParams(settings, { mode: "files", filePath: null });
    expect(files.has("tab")).toBe(false);
  });

  test("it stays while Settings stays open and clears on an explicit null", () => {
    const open = new URLSearchParams("view=settings&tab=domains");
    expect(buildAgentV2RouteSearchParams(open, { mode: "settings", filePath: null }).get("tab")).toBe("domains");
    expect(
      buildAgentV2RouteSearchParams(open, { mode: "settings", filePath: null, settingsTab: null }).has("tab"),
    ).toBe(false);
  });
});
