import { describe, expect, test } from "bun:test";
import type { APP_CONNECTION_STATUSES } from "../../api/apps";
import {
  appConnectionState,
  appInitials,
  CUSTOM_APP_FALLBACK_NAME,
  canStartConnect,
  confirmConnectResult,
  connectedAppEntries,
  connectedToolkits,
  connectLaunchAction,
  connectResultAppName,
  connectResultQuery,
  connectReturnNotice,
  fallbackAppName,
  firstPartyAppStates,
  githubAppConnectionState,
  isCustomAppId,
  joinNames,
  MAX_APPS_PER_CONNECT,
  mcpAppStates,
  NATIVE_CONNECT_UNAVAILABLE_COPY,
  parseConnectResult,
  pickAppConnection,
  presetSelection,
  safeReturnPath,
  withConnectionEnabled,
} from "../apps-connect";

describe("selection", () => {
  test("a preset skips connected apps and never exceeds the cap", () => {
    expect(presetSelection(["gmail", "googlecalendar", "googledrive"], new Set(["gmail"]))).toEqual([
      "googlecalendar",
      "googledrive",
    ]);
    const many = Array.from({ length: 14 }, (_, i) => `t${i}`);
    expect(presetSelection(many, new Set())).toHaveLength(MAX_APPS_PER_CONNECT);
  });
});

describe("canStartConnect", () => {
  test("only the phone app without a hand-off is held back", () => {
    expect(canStartConnect("native", false)).toBe(false);
    expect(canStartConnect("native", true)).toBe(true);
    expect(canStartConnect("browser", false)).toBe(true);
    expect(canStartConnect("desktop", false)).toBe(true);
  });
});

describe("connectLaunchAction", () => {
  test("browser navigates in the same tab, but keeps the tab for a hand-off that asks for a code", () => {
    expect(connectLaunchAction("browser", false)).toBe("navigate");
    expect(connectLaunchAction("browser", true)).toBe("open_link");
  });

  test("desktop app always opens the system browser", () => {
    expect(connectLaunchAction("desktop", false)).toBe("system_browser");
    expect(connectLaunchAction("desktop", true)).toBe("system_browser");
  });

  test("phone app navigates only to an external hand-off, otherwise it cannot connect yet", () => {
    expect(connectLaunchAction("native", true)).toBe("navigate");
    expect(connectLaunchAction("native", false)).toBe("native_unavailable");
  });
});

describe("NATIVE_CONNECT_UNAVAILABLE_COPY", () => {
  test("points the person at a surface that can connect", () => {
    expect(NATIVE_CONNECT_UNAVAILABLE_COPY).toEndWith(" or the desktop app.");
  });

});

describe("parseConnectResult", () => {
  test("reads done, failed and a known reason", () => {
    expect(parseConnectResult("?done=gmail,slack&failed=discord&reason=expired&return_to=/apps")).toEqual({
      done: ["gmail", "slack"],
      failed: ["discord"],
      reason: "expired",
    });
  });

  test("no outcome params means no strip", () => {
    expect(parseConnectResult("")).toBeNull();
    expect(parseConnectResult("?project=abc")).toBeNull();
    expect(parseConnectResult("?done=&failed=")).toBeNull();
  });

  test("drops non-slug values, duplicates, and an unknown reason", () => {
    expect(parseConnectResult(new URLSearchParams("done=gmail,<script>,gmail,GOOGLE_DOCS&reason=hacked"))).toEqual({
      done: ["gmail", "google_docs"],
      failed: [],
      reason: null,
    });
  });

  test("an app listed as both done and failed counts as done", () => {
    expect(parseConnectResult("?done=gmail&failed=gmail,slack")?.failed).toEqual(["slack"]);
  });

  test("round-trips through connectResultQuery", () => {
    const result = { done: ["gmail"], failed: ["discord"], reason: "mismatch" as const };
    expect(parseConnectResult(connectResultQuery(result))).toEqual(result);
  });
});

describe("safeReturnPath", () => {
  test("keeps same-origin paths and rejects everything else", () => {
    expect(safeReturnPath("/apps")).toBe("/apps");
    expect(safeReturnPath("/apps?project=1")).toBe("/apps?project=1");
    expect(safeReturnPath(null)).toBe("/apps");
    expect(safeReturnPath("//evil.example")).toBe("/apps");
    expect(safeReturnPath("https://evil.example")).toBe("/apps");
    expect(safeReturnPath("/\\evil.example")).toBe("/apps");
    expect(safeReturnPath("javascript:alert(1)")).toBe("/apps");
    expect(safeReturnPath("/\t/evil.example")).toBe("/apps");
    expect(safeReturnPath("/\n/evil.example")).toBe("/apps");
  });
});

const conn = (toolkit: string, status: (typeof APP_CONNECTION_STATUSES)[number]) => ({ toolkit, status });

describe("confirmConnectResult", () => {
  test("claims an app as ready only while it has an active connection", () => {
    // ?done=gmail,slack outlives the chain: Slack was disconnected since, Notion only expired.
    const result = { done: ["gmail", "slack", "notion"], failed: ["discord"], reason: null };
    const connections = [conn("gmail", "active"), conn("slack", "revoked"), conn("notion", "expired")];
    expect(confirmConnectResult(result, connections)).toEqual({ done: ["gmail"], failed: ["discord"], reason: null });
  });

  test("drops a skipped app that is connected by now, keeping the reason", () => {
    const result = { done: [], failed: ["discord", "slack"], reason: "expired" as const };
    expect(confirmConnectResult(result, [conn("discord", "active")])).toEqual({
      done: [],
      failed: ["slack"],
      reason: "expired",
    });
  });

  test("a hand-written outcome the connections do not back says nothing", () => {
    expect(confirmConnectResult({ done: ["slack"], failed: [], reason: null }, [])).toBeNull();
    expect(confirmConnectResult({ done: [], failed: ["gmail"], reason: null }, [conn("gmail", "active")])).toBeNull();
  });

  test("a custom app comes back as its installation id, backed only by this person's own sign-in", () => {
    const signedIn = "0f3b2c9e-6d4a-4f1b-9c2e-1a2b3c4d5e6f";
    const pending = "7a8b9c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d";
    const parsed = parseConnectResult(`done=${signedIn},${pending}&failed=gmail`);
    expect(parsed?.done).toEqual([signedIn, pending]);
    const customApps = [
      { installationId: signedIn, userOauth: { issuerHost: "a", resourceHost: "r", state: "signed_in" as const } },
      { installationId: pending, userOauth: { issuerHost: "a", resourceHost: "r", state: "needs_sign_in" as const } },
    ];
    expect(confirmConnectResult(parsed!, [], customApps)).toEqual({
      done: [signedIn],
      failed: ["gmail"],
      reason: null,
    });
    // A failed sign-in that the person has since completed is no longer a failure.
    expect(confirmConnectResult({ done: [], failed: [signedIn], reason: null }, [], customApps)).toBeNull();
    // Without the custom apps list nothing backs the id, so the strip says nothing about it.
    expect(confirmConnectResult({ done: [signedIn], failed: [], reason: null }, [])).toBeNull();
  });
});

describe("connectedToolkits", () => {
  test("revoked rows do not hide their app from Verified", () => {
    const rows = [conn("gmail", "active"), conn("slack", "revoked"), conn("notion", "expired")];
    expect([...connectedToolkits(rows)]).toEqual(["gmail", "notion"]);
  });
});

describe("names", () => {
  test("joins lists the way the strip reads them", () => {
    expect(joinNames([])).toBe("");
    expect(joinNames(["Gmail"])).toBe("Gmail");
    expect(joinNames(["Gmail", "Slack"])).toBe("Gmail and Slack");
    expect(joinNames(["Gmail", "Slack", "Notion"])).toBe("Gmail, Slack and Notion");
  });

  test("falls back to a readable slug and two initials", () => {
    expect(fallbackAppName("google_drive")).toBe("Google drive");
    expect(appInitials("Google Calendar")).toBe("GC");
    expect(appInitials("notion")).toBe("N");
    expect(appInitials("")).toBe("?");
  });
});

describe("connectReturnNotice", () => {
  test("a failed sign-in back in a chat is named, and the outcome leaves the URL", () => {
    expect(connectReturnNotice("/tasks/t-1", "?tab=files&failed=slack,google_drive&reason=expired")).toEqual({
      failed: ["slack", "google_drive"],
      failureText: "Slack and Google drive weren't connected — the sign-in took too long. Try again.",
      search: "?tab=files",
    });
  });

  test("a success only strips the outcome; the pending scope settles it", () => {
    expect(connectReturnNotice("/projects/p-1", "?done=gmail")).toEqual({ failed: [], failureText: null, search: "" });
  });

  test("Explore's Apps tab and URLs without an outcome are left alone", () => {
    expect(connectReturnNotice("/explore", "?type=apps&failed=slack")).toBeNull();
    expect(connectReturnNotice("/tasks/t-1", "?tab=files")).toBeNull();
  });
});

describe("withConnectionEnabled", () => {
  test("sets enabled on one row and leaves the others untouched", () => {
    const rows = [
      { id: "a", enabled: true },
      { id: "b", enabled: true },
    ];
    expect(withConnectionEnabled(rows, "b", false)).toEqual([
      { id: "a", enabled: true },
      { id: "b", enabled: false },
    ]);
    expect(rows[1]?.enabled).toBe(true);
  });
});

describe("connectedAppEntries", () => {
  const conn = (toolkit: string, name: string, status: "active" | "expired" | "revoked" = "active") => ({
    id: `c-${toolkit}`,
    toolkit,
    name,
    logoUrl: `/apps/logos/${toolkit}`,
    trust: "beta" as const,
    accountLabel: null,
    status,
    enabled: true,
    createdAt: "2026-10-16T00:00:00.000Z",
    lastUsedAt: null,
  });
  const slack = {
    toolkit: "slack",
    name: "Slack",
    description: "Read channels.",
    logoUrl: "/slack.svg",
    categories: ["Chat"],
    trust: "verified" as const,
    connectKind: "oauth" as const,
    signInLabel: null,
    capabilities: [],
    spendsMoney: false,
  };

  test("uses the catalog entry when loaded and builds one from the connection otherwise", () => {
    const rows = connectedAppEntries(
      [conn("slack", "Slack"), conn("hackernews", "Hacker News"), conn("notion", "Notion", "revoked")],
      [slack],
      "",
    );
    expect(rows.map((row) => [row.toolkit, row.name, row.description])).toEqual([
      ["slack", "Slack", "Read channels."],
      ["hackernews", "Hacker News", "Use Hacker News from your chats"],
    ]);
    expect(rows[1]?.logoUrl).toBe("/apps/logos/hackernews");
  });

  test("a search narrows Connected by name", () => {
    expect(
      connectedAppEntries([conn("slack", "Slack"), conn("hackernews", "Hacker News")], [], " hacker ").map(
        (row) => row.toolkit,
      ),
    ).toEqual(["hackernews"]);
  });

  const github = { ...slack, toolkit: "github", name: "GitHub", connectsVia: "github_app" as const };

  test("GitHub shows from Awesomic's own connection, never from a leftover Composio one", () => {
    const leftover = [conn("slack", "Slack"), conn("github", "GitHub")];
    const connected = firstPartyAppStates([slack, github], { github_app: "connected" });
    expect(connectedAppEntries(leftover, [slack, github], "", connected).map((row) => row.toolkit)).toEqual([
      "slack",
      "github",
    ]);
    const notConnected = firstPartyAppStates([slack, github], { github_app: null });
    expect(connectedAppEntries(leftover, [slack, github], "", notConnected).map((row) => row.toolkit)).toEqual([
      "slack",
    ]);
    expect(connectedAppEntries([], [slack, github], "slack", connected).map((row) => row.toolkit)).toEqual([]);
  });
});

describe("Awesomic's own GitHub connection", () => {
  const status = (connection: { status: "connected" | "needs_reconnect" } | null) => ({
    connection: connection && { ...connection, githubLogin: "octocat", connectedAt: "", updatedAt: "" },
  });

  test("connected reads as connected, an unreadable token as reconnect, none or unloaded as nothing", () => {
    expect(githubAppConnectionState(status({ status: "connected" }))).toBe("connected");
    expect(githubAppConnectionState(status({ status: "needs_reconnect" }))).toBe("reconnect");
    expect(githubAppConnectionState(status(null))).toBeNull();
    expect(githubAppConnectionState(null)).toBeNull();
  });

  test("only catalog apps Awesomic connects itself take a first-party state", () => {
    const states = firstPartyAppStates(
      [
        { toolkit: "github", connectsVia: "github_app" },
        { toolkit: "slack", connectsVia: "partner" },
      ],
      { github_app: "reconnect" },
    );
    expect([...states]).toEqual([["github", "reconnect"]]);
  });
});

describe("connection state", () => {
  type Status = (typeof APP_CONNECTION_STATUSES)[number];
  const row = (status: Status, enabled = true, toolkit = "gmail") => ({ toolkit, status, enabled });

  test("a paused connection is not connected, an expired one asks to reconnect, and the rest stay hidden", () => {
    expect(appConnectionState(row("active"))).toBe("connected");
    expect(appConnectionState(row("active", false))).toBe("paused");
    expect(appConnectionState(row("expired"))).toBe("reconnect");
    for (const status of ["pending", "failed", "revoked", "unsupported"] as const) {
      expect(appConnectionState(row(status))).toBeNull();
    }
  });

  test("picks a usable connection over a paused one, and paused over one needing sign-in", () => {
    const rows = [row("expired"), row("active", false), row("active", true, "slack"), row("revoked")];
    expect(pickAppConnection(rows, "gmail")?.state).toBe("paused");
    expect(pickAppConnection([...rows, row("active")], "gmail")?.state).toBe("connected");
    expect(pickAppConnection([row("revoked")], "gmail")).toBeNull();
  });
});

describe("Awesomic's own MCP apps", () => {
  const catalog = [
    { toolkit: "browser", connectsVia: "mcp" as const },
    { toolkit: "video-studio", connectsVia: "mcp" as const },
    { toolkit: "ordinal", connectsVia: "mcp" as const },
    { toolkit: "slack", connectsVia: "partner" as const },
  ];
  const server = (slug: string, installed: boolean, connected: boolean, installationId: string | null) => ({
    slug,
    installed,
    connected,
    installationId,
  });

  test("an added and connected one is connected; a system app, one not added, or one signed out is not", () => {
    const states = mcpAppStates(catalog, [
      server("browser", false, false, null),
      server("video-studio", true, true, "installation-1"),
      server("ordinal", true, false, "installation-2"),
      server("slack", true, true, "installation-3"),
    ]);
    expect([...states]).toEqual([
      ["browser", null],
      ["video-studio", "connected"],
      ["ordinal", null],
    ]);
    expect([...mcpAppStates(catalog, [])].every(([, state]) => state === null)).toBe(true);
  });
});

describe("connectResultAppName", () => {
  test("a custom app's installation id is never humanised: its display name, else a plain fallback", () => {
    const id = "d4c75615-c203-4ac5-8b1e-0f6a2b3c4d5e";
    expect(isCustomAppId(id)).toBe(true);
    expect(isCustomAppId("gmail")).toBe(false);
    expect(isCustomAppId("google_drive")).toBe(false);
    expect(connectResultAppName(id, new Map([[id, "Acme Wiki"]]))).toBe("Acme Wiki");
    expect(connectResultAppName(id, new Map())).toBe(CUSTOM_APP_FALLBACK_NAME);
    expect(connectResultAppName(id, new Map())).not.toContain("D4c75615");
    // Toolkit slugs keep their humanised fallback.
    expect(connectResultAppName("google_drive", new Map())).toBe("Google drive");
    expect(connectResultAppName("gmail", new Map([["gmail", "Gmail"]]))).toBe("Gmail");
  });
});
