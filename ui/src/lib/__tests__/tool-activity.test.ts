import { describe, expect, test } from "bun:test";
import { installedAppServerKey, normalizeToolActivity, TOOL_ACTIVITY_LABEL_MAX_CHARS } from "../tool-activity";

describe("normalizeToolActivity", () => {
  test("normalizes equivalent provider aliases", () => {
    for (const alias of ["Read", "read", "read_file", "readToolCall"]) {
      expect(normalizeToolActivity(alias)).toMatchObject({
        canonicalName: "read",
        category: "read",
        label: "Read file",
        routine: true,
      });
    }
    for (const alias of ["Bash", "Shell", "bash", "command_execution", "exec_command"]) {
      expect(normalizeToolActivity(alias)).toMatchObject({
        canonicalName: "command",
        category: "command",
        label: "Run command",
        routine: false,
      });
    }
  });

  test("batches only known read, search, fetch, and glob-style aliases", () => {
    for (const alias of ["Grep", "grep", "WebSearch", "web_search", "Glob", "glob", "WebFetch", "browse_url"]) {
      expect(normalizeToolActivity(alias).routine).toBe(true);
    }
    for (const alias of ["Write", "edit", "AskUserQuestion", "request_user_input", "generate_image", "Bash"]) {
      expect(normalizeToolActivity(alias).routine).toBe(false);
    }
    expect(normalizeToolActivity("Read", { isError: true }).routine).toBe(false);
  });

  test("keeps unknown aliases visible and consequential", () => {
    expect(normalizeToolActivity("vendor__mystery_action")).toEqual({
      canonicalName: "unknown",
      category: "unknown",
      label: "Vendor mystery action",
      routine: false,
      known: false,
    });
  });

  test("labels custom MCP tools like native activity", () => {
    expect(normalizeToolActivity("mcp__tool_team_notes__create_note")).toEqual({
      canonicalName: "generic",
      category: "generic",
      label: "Team Notes · Create note",
      routine: false,
      known: true,
      appLabel: "Team Notes",
    });
    expect(normalizeToolActivity("mcp__other_team_notes__create_note").known).toBe(false);
  });

  test("does not inherit object-prototype names as known aliases", () => {
    for (const alias of ["__proto__", "constructor"]) {
      const activity = normalizeToolActivity(alias);
      expect(activity.known).toBe(false);
      expect(activity.routine).toBe(false);
      expect(activity.category).toBe("unknown");
    }
  });

  test("bounds and sanitizes hostile unknown aliases before humanizing them", () => {
    const hostile = [
      "Compared,/workspace/ui/src/private-tool",
      "Bearer abc.def.ghi",
      "then;/app/worker/X_TOKEN=sk-live-secret",
      "\u0000",
      "x".repeat(1_000_000),
    ].join("__");
    const activity = normalizeToolActivity(hostile);

    expect(activity.known).toBe(false);
    expect(activity.routine).toBe(false);
    expect(activity.label.length).toBeLessThanOrEqual(TOOL_ACTIVITY_LABEL_MAX_CHARS);
    expect(activity.label).toContain("/workspace/ui/src/private tool");
    expect(activity.label).toContain("[REDACTED BEARER TOKEN]");
    expect(activity.label).toContain("[REDACTED]");
    expect(activity.label).toContain("[truncated]");
    expect(activity.label).toContain("/app/worker/");
    expect(activity.label).not.toContain("abc.def.ghi");
    expect(activity.label).not.toContain("sk-live-secret");
    expect(activity.label).not.toContain("\u0000");
  });

  test("preserves curated labels for known consequential MCP activity", () => {
    expect(normalizeToolActivity("mcp__imagegen__generate_image").label).toBe("Creating an image");
    expect(normalizeToolActivity("mcp__imagegen__edit_image").label).toBe("Refining an image");
    expect(normalizeToolActivity("mcp__imagegen__generate_video").label).toBe("Creating a video");
    expect(normalizeToolActivity("mcp__deploy__deploy_preview").label).toBe("Laying out the design");
    expect(normalizeToolActivity("mcp__quality__score_html").label).toBe("Running quality checks");
    expect(normalizeToolActivity("mcp__project_files__copy_project_files").label).toBe("Copying project files");
    expect(normalizeToolActivity("mcp__project_files__list_available_projects").label).toBe("Finding project assets");
    expect(normalizeToolActivity("mcp__tool_ordinal__ordinal_get_workspace_context").label).toBe(
      "Reading Ordinal workspace",
    );
  });

  test("labels every in-app browser tool in plain words", () => {
    const labels = Object.fromEntries(
      ["list_tabs", "open", "snapshot", "act", "wait", "read", "navigate", "screenshot", "close_tab"].map((name) => [
        name,
        normalizeToolActivity(`mcp__browser_tabs__${name}`).label,
      ]),
    );
    expect(labels).toEqual({
      list_tabs: "Checking your tabs",
      open: "Opening a page",
      snapshot: "Reading the page",
      act: "Clicking and typing",
      wait: "Waiting for the page",
      read: "Reading the page",
      navigate: "Going to a page",
      screenshot: "Looking at the page",
      close_tab: "Closing a tab",
    });
    expect(normalizeToolActivity("mcp__browser_tabs__act").routine).toBe(false);
    expect(normalizeToolActivity("mcp__browser_tabs__snapshot").routine).toBe(true);
  });

  test("installedAppServerKey mirrors mcpServerKeyForSlug", () => {
    expect(installedAppServerKey("qa-weather")).toBe("tool_qa_weather");
    expect(installedAppServerKey("ordinal")).toBe("tool_ordinal");
    expect(installedAppServerKey("a-b-c")).toBe("tool_a_b_c");
  });

  test("sentence-cases tool names", () => {
    for (const name of ["get_weather", "getWeather", "get-weather", "GET_WEATHER"]) {
      expect(normalizeToolActivity(`mcp__tool_qa_weather__${name}`).label).toBe("Qa Weather · Get weather");
    }
  });

  test("uses the attached app's display name for its tools", () => {
    const appNames = new Map([["tool_qa_weather", "QA Weather"]]);
    expect(normalizeToolActivity("mcp__tool_qa_weather__get_weather", { appNames })).toMatchObject({
      label: "QA Weather · Get weather",
      appLabel: "QA Weather",
    });
  });

  test("longest attached key wins when keys share a prefix", () => {
    const appNames = new Map([
      ["tool_notes", "Notes"],
      ["tool_notes__pro", "Notes Pro"],
    ]);
    expect(normalizeToolActivity("mcp__tool_notes__pro__create_note", { appNames }).label).toBe(
      "Notes Pro · Create note",
    );
    expect(normalizeToolActivity("mcp__tool_notes__create_note", { appNames }).label).toBe("Notes · Create note");
  });

  test("labels a provider's tool lookup as the app it targets", () => {
    const appNames = new Map([["tool_qa_weather", "QA Weather"]]);
    expect(
      normalizeToolActivity("getMcpToolsToolCall", { appNames, input: { server: "tool_qa_weather" } }),
    ).toMatchObject({ label: "QA Weather · Looked up tools", appLabel: "QA Weather", appLookup: true });
    expect(normalizeToolActivity("getMcpToolsToolCall", { input: { server: "tool_qa_weather" } }).label).toBe(
      "Qa Weather · Looked up tools",
    );
    // A lookup of a built-in server is not an installed app.
    expect(normalizeToolActivity("getMcpToolsToolCall", { input: { server: "browser" } }).category).toBe("unknown");
  });
});
