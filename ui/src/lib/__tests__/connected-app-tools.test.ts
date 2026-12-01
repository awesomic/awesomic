import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import type { AppIdentity } from "../../api/apps";
import { mobileActivityDetail } from "../../components/chat/MobileToolActivity";
import {
  appDirectoryRevision,
  CONNECTED_APP_TOOLS,
  claimAppLookups,
  collectConnectedAppToolkits,
  connectedAppToolkits,
  describeConnectedAppTool,
  releaseAppLookups,
  rememberAppIdentities,
  resetAppDirectoryForTests,
  resolveApp,
  segmentAppMentions,
  toolkitForToolSlug,
  usedAppsByClosingMessage,
} from "../connected-app-tools";
import { buildMobileActivityEntries } from "../mobile-tool-activity";
import { normalizeToolActivity } from "../tool-activity";
import { buildTurnWorkPreviews } from "../turn-work-preview";
import { formatUsageModel } from "../usage-charts";

const HN: AppIdentity = { toolkit: "hackernews", name: "Hacker News", logoUrl: "https://logos.example/hackernews" };
const GMAIL: AppIdentity = { toolkit: "gmail", name: "Gmail", logoUrl: "https://logos.example/gmail" };
const MAPS: AppIdentity = { toolkit: "google_maps", name: "Google Maps", logoUrl: "https://logos.example/maps" };
const directory = new Map([HN, GMAIL, MAPS].map((app) => [app.toolkit, app]));

function env(seq: number, content: AgentEventPayload, subagentId: string | null = null): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : content.type === "tool_result" ? "tool" : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId,
    createdAt: new Date(Date.UTC(2026, 9, 14, 23, 0, 0, seq)).toISOString(),
  };
}

const user = (seq: number, text = "Top stories?") => env(seq, { type: "message", role: "user", text });
const assistant = (seq: number, text: string) => env(seq, { type: "message", role: "assistant", text });
const run = (seq: number, slug: string) =>
  env(seq, { type: "tool_use", toolName: CONNECTED_APP_TOOLS.run, toolUseId: `t-${seq}`, input: { tool_slug: slug } });
const find = (seq: number, toolkits?: string[]) =>
  env(seq, {
    type: "tool_use",
    toolName: CONNECTED_APP_TOOLS.find,
    toolUseId: `t-${seq}`,
    input: { query: "top stories", ...(toolkits ? { toolkits } : {}) },
  });
const result = (seq: number, toolUseId: string, output: unknown) =>
  env(seq, { type: "tool_result", toolUseId, output, isError: false });

beforeEach(resetAppDirectoryForTests);
afterEach(resetAppDirectoryForTests);

describe("connected app tool rows", () => {
  test("a run reads as its app alone, never as the tool server or the action", () => {
    const view = describeConnectedAppTool(
      CONNECTED_APP_TOOLS.run,
      { tool_slug: "HACKERNEWS_GET_TOP_STORIES" },
      directory,
    );
    expect(view?.label).toBe("Hacker News");
    expect(view?.app).toEqual({ toolkit: "hackernews", name: "Hacker News", logoUrl: HN.logoUrl });
    expect(view?.lookup).toBe(false);
  });

  test("tool searches and schema reads read as the apps they look in, or 'Apps' when they name none", () => {
    expect(describeConnectedAppTool(CONNECTED_APP_TOOLS.find, { toolkits: ["hackernews"] }, directory)?.label).toBe(
      "Hacker News",
    );
    expect(
      describeConnectedAppTool(CONNECTED_APP_TOOLS.find, { toolkits: ["gmail", "hackernews"] }, directory)?.label,
    ).toBe("Gmail and Hacker News");
    expect(describeConnectedAppTool(CONNECTED_APP_TOOLS.find, { query: "anything" }, directory)?.label).toBe("Apps");
    expect(
      describeConnectedAppTool(CONNECTED_APP_TOOLS.schema, { tool_slugs: ["GMAIL_SEND_EMAIL"] }, directory)?.label,
    ).toBe("Gmail");
    expect(describeConnectedAppTool(CONNECTED_APP_TOOLS.list, {}, directory)?.label).toBe("Apps");
    expect(describeConnectedAppTool("mcp__browser__browse_url", {}, directory)).toBeNull();
  });

  test("an app the directory does not know yet reads as its slug, with initials for an icon", () => {
    const view = describeConnectedAppTool(CONNECTED_APP_TOOLS.run, { tool_slug: "NOTION_SEARCH_PAGES" }, new Map());
    expect(view?.label).toBe("Notion");
    expect(view?.app?.logoUrl).toBe("");
    expect(resolveApp("google_drive", new Map()).name).toBe("Google drive");
  });

  test("a slug belongs to the longest app name the directory knows, else its first word", () => {
    expect(toolkitForToolSlug("GOOGLE_MAPS_SEARCH_PLACES", directory)).toBe("google_maps");
    expect(toolkitForToolSlug("GOOGLE_MAPS_SEARCH_PLACES", new Map())).toBe("google");
    expect(toolkitForToolSlug("not a slug", directory)).toBeNull();
  });

  test("a tool search result teaches which app a slug belongs to", () => {
    const transcript = [
      find(1),
      result(2, "t-1", [
        {
          type: "text",
          text: JSON.stringify({ tools: [{ tool_slug: "GOOGLE_MAPS_TEXT_SEARCH", app: "google_maps" }] }),
        },
      ]),
      run(3, "GOOGLE_MAPS_TEXT_SEARCH"),
    ];
    // Before the search result is read, the first word is the best guess.
    expect(toolkitForToolSlug("GOOGLE_MAPS_TEXT_SEARCH")).toBe("google");
    const before = appDirectoryRevision();
    expect(collectConnectedAppToolkits(transcript)).toEqual(
      expect.arrayContaining(["google_maps", "google", "google_maps_text"]),
    );
    expect(appDirectoryRevision()).toBeGreaterThan(before);
    rememberAppIdentities([MAPS]);
    expect(describeConnectedAppTool(CONNECTED_APP_TOOLS.run, { tool_slug: "GOOGLE_MAPS_TEXT_SEARCH" })?.label).toBe(
      "Google Maps",
    );
  });

  test("a transcript read through the API client (camelCased keys) reads the same", () => {
    expect(
      describeConnectedAppTool(CONNECTED_APP_TOOLS.run, { toolSlug: "HACKERNEWS_GET_TOP_STORIES" }, directory)?.label,
    ).toBe("Hacker News");
    expect(
      describeConnectedAppTool(CONNECTED_APP_TOOLS.schema, { toolSlugs: ["GMAIL_SEND_EMAIL"] }, directory)?.label,
    ).toBe("Gmail");
  });

  test("malformed inputs name no app instead of throwing", () => {
    expect(connectedAppToolkits(CONNECTED_APP_TOOLS.run, null, directory)).toEqual([]);
    expect(connectedAppToolkits(CONNECTED_APP_TOOLS.find, { toolkits: ["../etc", 3, "GMAIL"] }, directory)).toEqual([
      "gmail",
    ]);
    expect(describeConnectedAppTool(CONNECTED_APP_TOOLS.run, { tool_slug: 42 }, directory)?.label).toBe("Apps");
  });
});

describe("connected apps across the chat", () => {
  test("tool activity no longer reads 'Apps apps run' and attributes calls to the app", () => {
    const activity = normalizeToolActivity(CONNECTED_APP_TOOLS.run, {
      input: { tool_slug: "HACKERNEWS_GET_ITEM_WITH_ID" },
      connectedApps: directory,
    });
    expect(activity.label).toBe("Hacker News");
    expect(activity.label).not.toMatch(/apps apps/i);
    expect(activity.appLabel).toBe("Hacker News");
    expect(activity.appLookup).toBeUndefined();
    const lookup = normalizeToolActivity(CONNECTED_APP_TOOLS.find, {
      input: { toolkits: ["hackernews"] },
      connectedApps: directory,
    });
    expect(lookup).toMatchObject({ appLabel: "Hacker News", appLookup: true });
    expect(normalizeToolActivity(CONNECTED_APP_TOOLS.list, { connectedApps: directory }).appLookup).toBeUndefined();
  });

  test("a turn's collapsed summary names the app it used instead of 'other tools'", () => {
    rememberAppIdentities([HN]);
    const transcript = [
      user(1),
      find(2, ["hackernews"]),
      result(3, "t-2", "{}"),
      run(4, "HACKERNEWS_GET_TOP_STORIES"),
      result(5, "t-4", "{}"),
      run(6, "HACKERNEWS_GET_ITEM_WITH_ID"),
      result(7, "t-6", "{}"),
      assistant(8, "Here are the stories."),
      env(9, { type: "lifecycle", status: "idle" }),
    ];
    const [preview] = buildTurnWorkPreviews(transcript);
    expect(preview?.summaryText).toContain("Used Hacker News ×2");
    expect(preview?.summaryText).not.toContain("other tool");
  });

  test("phone activity: every call into one app is one row with its logo and name and no detail", () => {
    rememberAppIdentities([HN, GMAIL]);
    const entries = buildMobileActivityEntries(
      [
        user(1),
        find(2, ["hackernews"]),
        run(3, "HACKERNEWS_GET_TOP_STORIES"),
        run(4, "HACKERNEWS_GET_ITEM_WITH_ID"),
        run(5, "GMAIL_SEND_EMAIL"),
      ],
      "idle",
      { activeTasks: [], stoppedAtTurnEnd: null },
    );
    const apps = entries.filter((entry) => entry.kind === "generic");
    expect(apps.map((entry) => [entry.label, entry.envelopes.length])).toEqual([
      ["Hacker News", 3],
      ["Gmail", 1],
    ]);
    for (const entry of apps) expect(mobileActivityDetail(entry)).toBeNull();
  });

  test("desktop activity: back-to-back calls into one app are one row, showing the latest call", () => {
    rememberAppIdentities([HN, GMAIL]);
    const [preview] = buildTurnWorkPreviews([
      user(1),
      find(2, ["hackernews"]),
      run(3, "HACKERNEWS_GET_TOP_STORIES"),
      run(4, "HACKERNEWS_GET_ITEM_WITH_ID"),
      run(5, "GMAIL_SEND_EMAIL"),
      env(6, { type: "lifecycle", status: "running" }),
    ]);
    expect(preview?.consequentialEnvelopes.map((envelope) => envelope.id)).toEqual(["env-4", "env-5"]);
  });

  test("the reply that closes a turn carries the apps it ran", () => {
    const transcript = [
      user(1),
      find(2, ["gmail"]),
      run(3, "HACKERNEWS_GET_TOP_STORIES"),
      assistant(4, "Reading the front page."),
      run(6, "GMAIL_SEND_EMAIL"),
      run(7, "HACKERNEWS_GET_ITEM_WITH_ID"),
      assistant(8, "Done."),
      user(9, "Thanks"),
      assistant(10, "Anytime."),
    ];
    const used = usedAppsByClosingMessage(transcript, directory);
    expect([...used.entries()]).toEqual([["env-8", { toolkits: ["hackernews", "gmail"], personal: new Map() }]]);
  });

  test("a lookup that failed can be asked again; one already asked is not", () => {
    expect(claimAppLookups(["gmail", "gmail", "Bad!"])).toEqual(["gmail"]);
    expect(claimAppLookups(["gmail"])).toEqual([]);
    releaseAppLookups(["gmail"]);
    expect(claimAppLookups(["gmail"])).toEqual(["gmail"]);
  });

  test("usage rows name the app from the directory", () => {
    rememberAppIdentities([HN]);
    expect(formatUsageModel("composio:call:hackernews:HACKERNEWS_GET_TOP_STORIES")).toBe(
      "Hacker News · get top stories",
    );
  });
});

describe("segmentAppMentions", () => {
  test("a person's message shows each app it names, as written, as a whole word", () => {
    const segments = segmentAppMentions("Use my Hacker News app, then Gmail it to me", directory);
    expect(segments.map((segment) => (segment.kind === "app" ? `[${segment.app.toolkit}]` : segment.text))).toEqual([
      "Use my ",
      "[hackernews]",
      " app, then ",
      "[gmail]",
      " it to me",
    ]);
  });

  test("lowercase words, parts of words and unknown apps stay plain text", () => {
    for (const text of ["hacker news is fun", "Gmails pile up", "MyGmail", "Use Slack"]) {
      expect(segmentAppMentions(text, directory)).toEqual([{ kind: "text", text }]);
    }
  });

  test("names shorter than three letters never match; empty text stays one segment", () => {
    const short = new Map([["x", { toolkit: "x", name: "X", logoUrl: "" }]]);
    expect(segmentAppMentions("Post on X", short)).toEqual([{ kind: "text", text: "Post on X" }]);
    expect(segmentAppMentions("", directory)).toEqual([{ kind: "text", text: "" }]);
  });
});
