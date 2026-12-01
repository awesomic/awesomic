import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { AppConnection, AppEntry, EnabledAppsCatalog } from "../../../api/apps";
import type { McpServer } from "../../../api/mcp";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const verifiedApp: AppEntry = {
  toolkit: "slack",
  name: "Slack",
  description: "Send messages and read channels.",
  logoUrl: "/apps/logos/slack",
  categories: ["Communication"],
  trust: "verified",
  connectKind: "oauth",
  connectsVia: "partner",
  signInLabel: "Sign in with Slack",
  capabilities: [{ label: "Send messages" }],
  spendsMoney: false,
};

const catalog = (apps: AppEntry[]): EnabledAppsCatalog => ({
  enabled: true,
  verified: apps.filter((app) => app.trust === "verified"),
  firstParty: apps.filter((app) => app.connectsVia === "github_app" || app.connectsVia === "mcp"),
  presets: [],
  comingSoon: [],
  connectionPriceNote: null,
  iosHandoffAvailable: true,
  categories: ["Communication"],
  apps,
  total: apps.length,
  nextCursor: null,
});

let currentCatalog: EnabledAppsCatalog | { enabled: false } = catalog([verifiedApp]);
/** Later search pages by cursor; the first page is `currentCatalog`. */
let catalogPages: Record<string, EnabledAppsCatalog> = {};
const getAppsCatalog = mock(
  async (query?: { cursor?: string | null }) =>
    (query?.cursor ? catalogPages[query.cursor] : undefined) ?? currentCatalog,
);
let currentConnections: {
  connections: AppConnection[];
  unfinished: { toolkit: string; name: string }[];
} = { connections: [], unfinished: [] };
let currentMcpServers: McpServer[] = [];
/** What the server answers for a search or category; the MCP rows have their own categories. */
let filteredMcpServers: McpServer[] | null = null;
const authState = { user: { id: "user-1", teamId: "team-1" } };
let currentShell = "browser";
let currentGithubState: "connected" | "reconnect" | null = null;
const startFirstPartySignIn = mock((_via: string) => undefined);
let latestDialogOnAdd: ((scope: { type: "user" }) => void) | null = null;
const openInSystemBrowser = mock((_url: string) => undefined);
const switchAppConnection = mock(async (_connection: { id: string }, _enabled: boolean) => true);
const startAppConnections = mock(async (_toolkits: readonly string[], _returnTo: string) => ({
  queueId: "queue-1",
  firstUrl: "https://connect.example.test/go",
  openExternally: true,
  confirmCode: "123456",
}));

const askForApp = mock(async (toolkit: string) => ({ toolkit, count: 1, asked: true }));

mock.module("@/api/apps", () => ({
  askForApp,
  getAppsCatalog,
  // Prefixed like the real resolver, so a row that resolves before AppLogo does shows up as `/api/api/…`.
  resolveAppLogoUrl: (url: string) => (url.startsWith("/") ? `/api${url}` : url),
  startAppConnections,
}));

const startCustomMcpOAuth = mock(async (_installationId: string, _returnTo: string) => ({
  firstUrl: "https://connect.example.test/go?handoff=custom",
  openExternally: true,
  confirmCode: "654321",
}));
mock.module("@/api/mcp", () => ({
  listMcpServers: async (params: { q?: string; category?: string } = {}) => ({
    servers: params.q || params.category ? (filteredMcpServers ?? currentMcpServers) : currentMcpServers,
  }),
  startCustomMcpOAuth,
}));
mock.module("@/hooks/use-editable-projects", () => ({
  useEditableProjectPicker: () => ({ projects: [], error: null, retry: () => undefined }),
}));
// The sheet is its own test; here it records what the page hands it and offers its close.
let currentCanAddCustomApps = false;
let latestSheetProps: { prefill?: unknown; onPrefillConsumed?: () => void } | null = null;
mock.module("@/components/agent-tools/AddCustomAppSheet", () => ({
  AddCustomAppSheet: (props: { prefill?: unknown; onPrefillConsumed?: () => void }) => {
    latestSheetProps = props;
    return null;
  },
  canAddCustomApps: () => currentCanAddCustomApps,
  canUseTeamCustomAppScope: () => false,
}));
mock.module("@/components/connect/ConnectDialog", () => ({
  ConnectDialog: ({ onAdd }: { onAdd: (scope: { type: "user" }) => void }) => {
    latestDialogOnAdd = onAdd;
    return null;
  },
  SkillConnectDialog: ({ trigger }: { trigger: ReactNode }) => <>{trigger}</>,
}));
mock.module("@/components/apps/AppLogo", () => ({
  AppLogo: ({ name, logoUrl }: { name: string; logoUrl: string }) => <span data-logo={logoUrl}>{name} logo</span>,
}));
mock.module("@/components/explore/ExploreRow", () => ({
  ExploreRow: ({
    title,
    description,
    media,
    leadingBadge,
    useLabel,
    onUse,
    previewHref,
    trailingAction,
  }: {
    title: string;
    description: string;
    media?: ReactNode;
    leadingBadge?: ReactNode;
    useLabel: string;
    onUse: () => void;
    previewHref?: string;
    trailingAction?: ReactNode;
  }) => (
    <li data-preview-href={previewHref}>
      {media}
      <span>{title}</span>
      <span>{description}</span>
      {leadingBadge}
      <button type="button" onClick={onUse}>
        {useLabel}
      </button>
      {trailingAction}
    </li>
  ),
}));
mock.module("@/hooks/use-personal-apps", () => ({
  useGithubAppConnection: () => ({ status: null, state: currentGithubState, refresh: async () => undefined }),
  startFirstPartySignIn,
  currentAppsShell: () => currentShell,
  openInSystemBrowser,
  switchAppConnection,
  useAppConnections: () => {
    // Stateful like the real hook, so an optimistic `update` re-renders the rows.
    const [rows, setRows] = useState(currentConnections.connections);
    return {
      connections: rows,
      unfinished: currentConnections.unfinished,
      loaded: true,
      error: null,
      refresh: async () => undefined,
      update: (change: (connections: AppConnection[]) => AppConnection[]) => setRows(change),
    };
  },
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (selector: (state: { user: { id: string; teamId: string } }) => unknown) => selector(authState),
}));

const { ExploreApps } = await import("../ExploreApps");
const { buildExploreSubmissionPayload } = await import("../../prompt/use-explore-attachments");
const { useComposerAttachmentStore } = await import("../../../stores/composer-attachment-store");
const { readPendingAppConnectScope } = await import("../../../lib/connect-return-to");

let root: Root | null = null;
/** The router's current search, so a test can see what the page left in the URL. */
let currentSearch = "";
function LocationProbe() {
  currentSearch = useLocation().search;
  return null;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  currentCatalog = catalog([verifiedApp]);
  catalogPages = {};
  getAppsCatalog.mockClear();
  currentConnections = { connections: [], unfinished: [] };
  currentMcpServers = [];
  filteredMcpServers = null;
  currentShell = "browser";
  currentGithubState = null;
  startFirstPartySignIn.mockClear();
  latestDialogOnAdd = null;
  openInSystemBrowser.mockClear();
  switchAppConnection.mockClear();
  startAppConnections.mockClear();
  startCustomMcpOAuth.mockClear();
  askForApp.mockClear();
  sessionStorage.clear();
  useComposerAttachmentStore.setState({ explore: [] });
  currentCanAddCustomApps = false;
  latestSheetProps = null;
  currentSearch = "";
});

async function renderApps(
  entry = "/explore?type=apps",
  query = "",
  onCategoriesChange?: (categories: readonly string[]) => void,
): Promise<HTMLElement> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  // A logo Studio ships in ui/public is served from the page's own origin.
  Object.assign(window, { location: new URL("https://studio.test/explore?type=apps") });
  Object.assign(globalThis, {
    document,
    window,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[entry]}>
        <ExploreApps query={query} onCategoriesChange={onCategoriesChange} />
        <LocationProbe />
      </MemoryRouter>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

describe("ExploreApps", () => {
  test("renders the trust line, Verified mark, and unfinished sign-in prompt", async () => {
    currentConnections = { connections: [], unfinished: [{ toolkit: "slack", name: "Slack" }] };
    const container = await renderApps();

    expect(container.textContent).toContain("Connections are private to you");
    expect(container.textContent).toContain("Verified");
    expect(container.textContent).toContain("Finish connecting Slack?");
    expect(container.textContent).toContain("You started signing in but didn't finish.");
  });

  test("app rows hand AppLogo the server's logo path once, so logos are not resolved twice", async () => {
    const container = await renderApps();
    const logos = [...container.querySelectorAll("[data-logo]")].map((node) => node.getAttribute("data-logo"));
    expect(logos).toContain("/apps/logos/slack");
    expect(logos.some((logo) => logo?.startsWith("/api/"))).toBe(false);
  });

  test("Details links keep the project, task and source the page was opened from", async () => {
    currentMcpServers = [
      {
        id: "server-1",
        installationId: null,
        slug: "ordinal",
        displayName: "Ordinal",
        description: "Plan posts.",
        serverType: "remote",
        source: "custom",
        installed: false,
        connected: false,
        registryMetadata: {},
      },
    ];
    const container = await renderApps("/explore?type=apps&project=p-1&task=t-1&from=project&q=x");
    const hrefs = [...container.querySelectorAll("li[data-preview-href]")].map((row) =>
      row.getAttribute("data-preview-href"),
    );

    expect(hrefs).toContain("/explore/apps/ordinal?project=p-1&task=t-1&from=project");
    expect(hrefs).toContain("/explore/apps/slack?project=p-1&task=t-1&from=project");
  });

  test("Connected shows Pause, Resume for a paused app, and Reconnect for an expired sign-in", async () => {
    const connection = (toolkit: string, status: AppConnection["status"], enabled: boolean): AppConnection => ({
      id: `connection-${toolkit}`,
      toolkit,
      name: toolkit,
      logoUrl: `/apps/logos/${toolkit}`,
      trust: "verified",
      accountLabel: null,
      status,
      enabled,
      createdAt: "2026-10-16T00:00:00.000Z",
      lastUsedAt: null,
    });
    currentCatalog = catalog([
      verifiedApp,
      { ...verifiedApp, toolkit: "gmail", name: "Gmail" },
      { ...verifiedApp, toolkit: "notion", name: "Notion" },
    ]);
    currentConnections = {
      connections: [
        connection("slack", "active", true),
        connection("gmail", "active", false),
        connection("notion", "expired", true),
      ],
      unfinished: [],
    };
    const container = await renderApps();
    const connected = container.querySelector("section[aria-labelledby='explore-connected-apps']");
    const button = (label: string) =>
      [...(connected?.querySelectorAll("button") ?? [])].find((item) => item.getAttribute("aria-label") === label);

    expect(connected?.textContent).toContain("Paused");
    expect(connected?.textContent).toContain("Sign-in expired");
    expect(button("Pause Slack")).toBeDefined();

    await act(async () => button("Resume Gmail")?.click());
    expect(switchAppConnection.mock.calls[0]?.[0].id).toBe("connection-gmail");
    expect(switchAppConnection.mock.calls[0]?.[1]).toBe(true);

    await act(async () => button("Reconnect Notion")?.click());
    await act(async () => {
      latestDialogOnAdd?.({ type: "user" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(startAppConnections.mock.calls[0]?.[0]).toEqual(["notion"]);
  });

  // Composio's GitHub gave the agent no git history; GitHub is Awesomic's own GitHub App connection now.
  test("GitHub shows from Awesomic's own connection: Connected without Pause, Reconnect starts our sign-in", async () => {
    const githubApp: AppEntry = {
      ...verifiedApp,
      toolkit: "github",
      name: "GitHub",
      trust: "beta",
      connectsVia: "github_app",
      description: "Clone your repos, commit, push and open pull requests as you",
    };
    currentCatalog = catalog([verifiedApp, githubApp]);
    // A leftover Composio GitHub connection no longer decides the row.
    currentConnections = {
      connections: [
        {
          id: "composio-github",
          toolkit: "github",
          name: "GitHub",
          logoUrl: "/apps/logos/github",
          trust: "beta",
          accountLabel: null,
          status: "active",
          enabled: true,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    const connectedSection = (container: HTMLElement) =>
      container.querySelector("section[aria-labelledby='explore-connected-apps']");

    expect(connectedSection(await renderApps())).toBeNull();
    act(() => root?.unmount());

    currentGithubState = "connected";
    let container = await renderApps();
    expect(connectedSection(container)?.textContent).toContain("GitHub");
    expect(connectedSection(container)?.querySelector("button[aria-label='Pause GitHub']")).toBeNull();
    act(() => root?.unmount());

    currentGithubState = "reconnect";
    container = await renderApps();
    expect(connectedSection(container)?.textContent).toContain("Sign-in expired");
    await act(async () =>
      connectedSection(container)?.querySelector<HTMLButtonElement>("button[aria-label='Reconnect GitHub']")?.click(),
    );
    expect(startFirstPartySignIn.mock.calls).toEqual([["github_app"]]);
    expect(switchAppConnection).not.toHaveBeenCalled();
  });

  // All three local reviewers: Connected followed the filtered page, so another category dropped
  // our GitHub and brought back the leftover Composio row with a live Pause.
  test("under another category GitHub stays in Connected from our connection, never the Composio row", async () => {
    const githubApp: AppEntry = {
      ...verifiedApp,
      toolkit: "github",
      name: "GitHub",
      trust: "beta",
      connectsVia: "github_app",
    };
    // The Design page: GitHub is not on it, only in the unfiltered first-party list.
    currentCatalog = { ...catalog([verifiedApp]), firstParty: [githubApp] };
    currentConnections = {
      connections: [
        {
          id: "composio-github",
          toolkit: "github",
          name: "GitHub",
          logoUrl: "/apps/logos/github",
          trust: "beta",
          accountLabel: null,
          status: "active",
          enabled: true,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    const connectedSection = (container: HTMLElement) =>
      container.querySelector("section[aria-labelledby='explore-connected-apps']");

    expect(connectedSection(await renderApps("/explore?type=apps&category=Design"))).toBeNull();
    act(() => root?.unmount());

    currentGithubState = "connected";
    const container = await renderApps("/explore?type=apps&category=Design");
    expect(connectedSection(container)?.textContent).toContain("GitHub");
    expect(connectedSection(container)?.querySelector("button[aria-label='Pause GitHub']")).toBeNull();
  });

  test("Resume flips the row at once and flips back when the server refuses", async () => {
    let settle: (saved: boolean) => void = () => undefined;
    switchAppConnection.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        }),
    );
    currentConnections = {
      connections: [
        {
          id: "connection-slack",
          toolkit: "slack",
          name: "Slack",
          logoUrl: "/apps/logos/slack",
          trust: "verified",
          accountLabel: null,
          status: "active",
          enabled: false,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    const container = await renderApps();
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((item) => item.getAttribute("aria-label") === label);

    await act(async () => button("Resume Slack")?.click());
    expect(button("Pause Slack")).toBeDefined();
    expect(button("Resume Slack")).toBeUndefined();

    await act(async () => {
      settle(false);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(button("Resume Slack")).toBeDefined();
    expect(button("Pause Slack")).toBeUndefined();
  });

  test("a paused app is added to a message as not connected", async () => {
    currentConnections = {
      connections: [
        {
          id: "connection-slack",
          toolkit: "slack",
          name: "Slack",
          logoUrl: "/apps/logos/slack",
          trust: "verified",
          accountLabel: null,
          status: "active",
          enabled: false,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    const container = await renderApps();
    const add = [...container.querySelectorAll("button")].find((item) => item.textContent === "Add to message");
    await act(async () => add?.click());

    expect(useComposerAttachmentStore.getState().explore[0]?.meta.connected).toBe(false);
  });

  test("hides Connected when the current search has no connected rows", async () => {
    currentConnections = {
      connections: [
        {
          id: "connection-1",
          toolkit: "gmail",
          name: "Gmail",
          logoUrl: "/apps/logos/gmail",
          trust: "verified",
          accountLabel: "local@example.test",
          status: "active",
          enabled: true,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    currentCatalog = catalog([verifiedApp]);
    const container = await renderApps("/explore?type=apps&q=slack", "slack");

    expect(container.querySelector("#explore-connected-apps")).toBeNull();
    expect(container.querySelector("#explore-all-apps")).not.toBeNull();
    expect(container.textContent).toContain("Slack");
  });

  test("Connected lists an app that is not on the loaded catalog page", async () => {
    currentConnections = {
      connections: [
        {
          id: "connection-hn",
          toolkit: "hackernews",
          name: "Hacker News",
          logoUrl: "/apps/logos/hackernews",
          trust: "beta",
          accountLabel: null,
          status: "active",
          enabled: true,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    const container = await renderApps();
    const connected = container.querySelector("section[aria-labelledby='explore-connected-apps']");

    expect(connected?.textContent).toContain("Hacker News");
    expect(connected?.querySelector("li")?.getAttribute("data-preview-href")).toBe("/explore/apps/hackernews");
  });

  test("sends a connected team app by installation id and refuses an unconnected server chip", async () => {
    currentMcpServers = [
      {
        id: "server-1",
        installationId: "installation-1",
        slug: "team-linear",
        displayName: "Team Linear",
        description: "Read and update issues.",
        serverType: "remote",
        source: "custom",
        installed: true,
        connected: true,
        registryMetadata: {},
      },
      {
        id: "server-2",
        installationId: null,
        slug: "team-figma",
        displayName: "Team Figma",
        description: "Inspect design files.",
        serverType: "remote",
        source: "custom",
        installed: false,
        connected: false,
        registryMetadata: {},
      },
    ];
    const container = await renderApps();
    const buttons = [...container.querySelectorAll("button")];

    await act(async () =>
      buttons.find((button) => button.parentElement?.textContent?.includes("Team Linear"))?.click(),
    );
    const attachments = useComposerAttachmentStore.getState().explore;
    expect(buildExploreSubmissionPayload({ text: "Update the launch issue", attachments }).appIds).toEqual([
      "installation-1",
    ]);
    expect(attachments[0]?.meta.installationId).not.toBe("server-1");

    await act(async () => buttons.find((button) => button.parentElement?.textContent?.includes("Team Figma"))?.click());
    expect(useComposerAttachmentStore.getState().explore).toHaveLength(1);
  });

  test("Connect in the desktop app opens sign-in in the browser and shows the confirm code", async () => {
    currentShell = "desktop";
    currentConnections = { connections: [], unfinished: [{ toolkit: "slack", name: "Slack" }] };
    const container = await renderApps();
    const resume = [...container.querySelectorAll("button")].find((button) => button.textContent === "Continue");
    await act(async () => resume?.click());
    await act(async () => {
      latestDialogOnAdd?.({ type: "user" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(startAppConnections.mock.calls[0]?.[0]).toEqual(["slack"]);
    expect(openInSystemBrowser).toHaveBeenCalledWith("https://connect.example.test/go");
    expect(container.textContent).toContain("Finish signing in in your browser");
    expect(container.textContent).toContain("123456");

    const dismiss = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Dismiss",
    );
    await act(async () => dismiss?.click());
    expect(container.textContent).not.toContain("Finish signing in in your browser");
  });

  test("the Workspace card stays out of search results", async () => {
    currentCatalog = {
      ...catalog([verifiedApp]),
      presets: [{ id: "google_workspace", name: "Workspace", description: "", toolkits: ["gmail", "slack"] }],
    };
    const browsing = await renderApps();
    expect(browsing.querySelector('[aria-label="Connect Workspace"]')).not.toBeNull();
    const searching = await renderApps("/explore?type=apps&q=zzz", "zzz");
    expect(searching.querySelector('[aria-label="Connect Workspace"]')).toBeNull();
  });

  test("a preset whose first app is connected signs in and scopes the next one", async () => {
    const gmail: AppEntry = { ...verifiedApp, toolkit: "gmail", name: "Gmail" };
    currentCatalog = {
      ...catalog([gmail, verifiedApp]),
      presets: [{ id: "google_workspace", name: "Workspace", description: "", toolkits: ["gmail", "slack"] }],
    };
    currentConnections = {
      connections: [
        {
          id: "connection-1",
          toolkit: "gmail",
          name: "Gmail",
          logoUrl: "/apps/logos/gmail",
          trust: "verified",
          accountLabel: "local@example.test",
          status: "active",
          enabled: true,
          createdAt: "2026-10-16T00:00:00.000Z",
          lastUsedAt: null,
        },
      ],
      unfinished: [],
    };
    const container = await renderApps();
    const connectPreset = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Connect Workspace",
    );
    await act(async () => connectPreset?.click());
    await act(async () => {
      latestDialogOnAdd?.({ type: "user" });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(startAppConnections.mock.calls[0]?.[0]).toEqual(["slack"]);
    expect(readPendingAppConnectScope()?.toolkit).toBe("slack");
  });

  const teamServer = (slug: string, displayName: string, sourceKind = "system"): McpServer =>
    ({
      id: `server-${slug}`,
      installationId: `installation-${slug}`,
      slug,
      displayName,
      description: `${displayName} from the MCP API.`,
      sourceKind,
      installed: true,
      connected: true,
      registryMetadata: {},
    }) as unknown as McpServer;

  /** One of Awesomic's own MCP apps, as the catalog lists it. */
  const ourApp = (toolkit: string, name: string, connectKind: AppEntry["connectKind"] = "none"): AppEntry => ({
    ...verifiedApp,
    toolkit,
    name,
    description: `${name}: our curated line`,
    logoUrl: `/apps/logos/${toolkit}`,
    categories: ["Design"],
    connectKind,
    connectsVia: "mcp",
    signInLabel: null,
  });
  const hackerNews: AppConnection = {
    id: "connection-hn",
    toolkit: "hackernews",
    name: "Hacker News",
    logoUrl: "/apps/logos/hackernews",
    trust: "beta",
    accountLabel: null,
    status: "active",
    enabled: true,
    createdAt: "2026-10-16T00:00:00.000Z",
    lastUsedAt: null,
  };
  const rowOf = (container: Element, section: string, title: string) =>
    [...container.querySelectorAll(`section[aria-labelledby='${section}'] li`)].find(
      (row) => row.querySelector("span:nth-of-type(2)")?.textContent === title,
    );

  // Product rule: our apps and the partner's look and sort the same; there is no separate Built in block.
  test("our apps sit among all apps in the catalog's order with its copy, and Connected shows only added ones", async () => {
    currentCatalog = catalog([ourApp("browser", "Browser"), verifiedApp, ourApp("video-studio", "Video Studio")]);
    currentMcpServers = [
      { ...teamServer("browser", "Browser"), installed: false, connected: false, installationId: null } as McpServer,
      teamServer("video-studio", "Video Studio", "verified_proxy"),
      teamServer("team-linear", "Team Linear", "team_private"),
      teamServer("catalog-mcp", "Catalog MCP", "verified_remote"),
    ];
    currentConnections = { connections: [hackerNews], unfinished: [] };
    const container = await renderApps();
    const order = [...container.querySelectorAll("section[aria-labelledby]")].map((section) =>
      section.getAttribute("aria-labelledby"),
    );

    expect(order).toEqual(["explore-connected-apps", "explore-team-apps", "explore-custom-apps", "explore-all-apps"]);
    const all = container.querySelector("section[aria-labelledby='explore-all-apps']");
    expect([...(all?.querySelectorAll("li > span:nth-of-type(2)") ?? [])].map((title) => title.textContent)).toEqual([
      "Browser",
      "Slack",
      "Video Studio",
    ]);
    expect(all?.textContent).toContain("Browser: our curated line");
    expect(all?.textContent).not.toContain("Browser from the MCP API.");
    // Our own logo, never the partner logo route's.
    expect(
      rowOf(container, "explore-all-apps", "Browser")?.querySelector("[data-logo]")?.getAttribute("data-logo"),
    ).not.toBe("/apps/logos/browser");
    const connected = container.querySelector("section[aria-labelledby='explore-connected-apps']");
    expect(connected?.textContent).toContain("Hacker News");
    expect(connected?.textContent).toContain("Video Studio");
    // A system app is never added, so it is not "connected"; an added MCP app has nothing to pause.
    expect(connected?.textContent).not.toContain("Browser");
    expect(rowOf(container, "explore-connected-apps", "Video Studio")?.textContent).not.toContain("Pause");
    expect(container.querySelector("section[aria-labelledby='explore-custom-apps']")?.textContent).toContain(
      "Team Linear",
    );
    expect(container.querySelector("section[aria-labelledby='explore-team-apps']")?.textContent).not.toContain(
      "Video Studio",
    );
  });

  test("Add to message on our apps: a system app is ready at once, one not added yet waits for its page", async () => {
    currentCatalog = catalog([ourApp("browser", "Browser"), ourApp("ordinal", "Ordinal", "oauth")]);
    currentMcpServers = [
      { ...teamServer("browser", "Browser"), installed: false, connected: false, installationId: null } as McpServer,
      {
        ...teamServer("ordinal", "Ordinal", "verified_remote"),
        installed: false,
        connected: false,
        installationId: null,
      } as McpServer,
    ];
    const container = await renderApps();
    for (const title of ["Browser", "Ordinal"]) {
      const add = rowOf(container, "explore-all-apps", title)?.querySelector("button");
      await act(async () => add?.click());
    }

    const [browser, ordinal] = useComposerAttachmentStore.getState().explore;
    expect(browser).toMatchObject({
      ref: "mcp:browser",
      title: "Browser",
      meta: { appKind: "mcp", connected: true, installationId: null },
    });
    expect(ordinal).toMatchObject({
      ref: "mcp:ordinal",
      title: "Ordinal",
      meta: { appKind: "mcp", connected: false, href: "/explore/apps/ordinal" },
    });
  });

  test("sections split custom apps from Your team, and show scope badges", async () => {
    currentMcpServers = [
      teamServer("catalog-mcp", "Catalog MCP", "verified_remote"),
      { ...teamServer("team-linear", "Team Linear", "team_private"), createdBy: "user-1", scopeType: "user" },
      { ...teamServer("team-docs", "Team Docs", "team_private"), createdBy: "teammate-1", scopeType: "team" },
    ];
    const container = await renderApps();

    const team = container.querySelector("section[aria-labelledby='explore-team-apps']");
    expect(team?.textContent).toContain("Catalog MCP");
    expect(team?.textContent).not.toContain("Team Linear");
    expect(team?.textContent).not.toContain("Team Docs");
    const custom = container.querySelector("section[aria-labelledby='explore-custom-apps']");
    expect(custom?.textContent).not.toContain("Catalog MCP");
    expect(custom?.textContent).toContain("Team Linear");
    expect(custom?.textContent).toContain("Team Docs");
    expect(custom?.textContent).toContain("Your app · Just me");
    expect(custom?.textContent).toContain("Custom app · Team");
  });

  test("a server without the app catalog still lists the team's custom apps", async () => {
    currentCatalog = { enabled: false };
    currentMcpServers = [
      { ...teamServer("team-linear", "Team Linear", "team_private"), createdBy: "user-1", scopeType: "user" },
    ];
    const container = await renderApps();

    const custom = container.querySelector("section[aria-labelledby='explore-custom-apps']");
    expect(custom?.textContent).toContain("Team Linear");
    expect(custom?.textContent).toContain("Your app · Just me");
    expect(container.querySelector("section[aria-labelledby='explore-all-apps']")?.textContent).toContain(
      "Apps are not available on this server",
    );
  });

  test("a category the MCP rows don't share still shows our connected app and keeps Browser ready", async () => {
    currentCatalog = catalog([ourApp("ordinal", "Ordinal", "oauth"), ourApp("browser", "Browser")]);
    currentMcpServers = [
      teamServer("ordinal", "Ordinal", "verified_remote"),
      { ...teamServer("browser", "Browser"), installed: false, connected: false, installationId: null } as McpServer,
    ];
    // Ordinal's own MCP category is Publishing and Browser's is Research: a curated category finds neither.
    filteredMcpServers = [];
    const container = await renderApps("/explore?type=apps&category=Social%20media");

    expect(container.querySelector("section[aria-labelledby='explore-connected-apps']")?.textContent).toContain(
      "Ordinal",
    );
    const add = rowOf(container, "explore-all-apps", "Browser")?.querySelector("button");
    await act(async () => add?.click());
    expect(useComposerAttachmentStore.getState().explore[0]).toMatchObject({
      ref: "mcp:browser",
      meta: { connected: true },
    });
  });

  test("internal team apps and brands the curated list covers are hidden", async () => {
    currentMcpServers = [
      teamServer("deploy", "Deploy Preview"),
      teamServer("quality", "Quality Review"),
      // Brands the curated list covers are hidden only while the team hasn't set them up.
      { ...teamServer("github", "Repo MCP", "verified_remote"), installed: false, connected: false },
      { ...teamServer("slack", "Chat MCP", "verified_remote"), installed: false, connected: false },
      { ...teamServer("figma", "Design MCP", "verified_remote"), installed: false, connected: false },
      teamServer("imagegen", "Image Generation"),
    ];
    const container = await renderApps();

    for (const hidden of ["Deploy Preview", "Quality Review", "Repo MCP", "Chat MCP", "Design MCP"]) {
      expect(container.textContent).not.toContain(hidden);
    }
    expect(container.textContent).toContain("Image Generation");
  });

  test("a search bigger than one page loads the next page on Load more", async () => {
    const betaApp = (toolkit: string, name: string): AppEntry => ({
      ...verifiedApp,
      toolkit,
      name,
      trust: "beta",
      description: `Use ${name} from your chats`,
    });
    currentCatalog = { ...catalog([betaApp("smartlead", "Smartlead")]), total: 2, nextCursor: "1" };
    catalogPages = { "1": catalog([betaApp("smartsheet", "Smartsheet")]) };
    const container = await renderApps("/explore?type=apps&q=smart", "smart");
    const loadMore = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Load more");

    expect(container.textContent).toContain("Smartlead");
    expect(container.textContent).not.toContain("Smartsheet");
    await act(async () => loadMore()?.click());

    expect(getAppsCatalog).toHaveBeenLastCalledWith({ q: "smart", category: null, cursor: "1" });
    expect(container.textContent).toContain("Smartlead");
    expect(container.textContent).toContain("Smartsheet");
    expect(loadMore()).toBeUndefined();
  });

  test("a search with no apps offers to ask us to add it", async () => {
    currentCatalog = catalog([]);
    const container = await renderApps("/explore?type=apps&q=zapier", "zapier");
    const ask = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Can't find zapier? Ask us to add it"),
    );
    await act(async () => ask?.click());

    expect(askForApp).toHaveBeenCalledWith("zapier");
    expect(container.textContent).toContain("Asked for zapier");
  });

  test("without the app catalog a search miss does not offer to ask for an app", async () => {
    currentCatalog = { enabled: false };
    const container = await renderApps("/explore?type=apps&q=zapier", "zapier");

    expect(container.textContent).toContain("Apps are not available on this server");
    expect(container.textContent).not.toContain("Ask us to add it");
  });

  test("a search that finds a built-in app is not a miss: no empty state, no ask button", async () => {
    currentCatalog = catalog([]);
    currentMcpServers = [teamServer("browser", "Browser")];
    const container = await renderApps("/explore?type=apps&q=browser", "browser");

    expect(container.textContent).toContain("Browser");
    expect(container.textContent).not.toContain("No apps match");
    expect(container.textContent).not.toContain("Ask us to add it");
  });

  test("a search with no letters or digits offers no ask button", async () => {
    currentCatalog = catalog([]);
    const container = await renderApps("/explore?type=apps&q=%21%21%21", "!!!");

    expect(container.textContent).toContain("No apps match");
    expect(container.textContent).not.toContain("Ask us to add it");
  });

  test("asking too often says so instead of a generic failure", async () => {
    const { ApiError } = await import("../../../api/client");
    askForApp.mockImplementationOnce(async () => {
      throw new ApiError({ status: 429, body: { error: "rate_limited" } });
    });
    currentCatalog = catalog([]);
    const container = await renderApps("/explore?type=apps&q=zapier", "zapier");
    const ask = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Ask us to add it"),
    );
    await act(async () => ask?.click());

    expect(container.textContent).toContain("Too many requests — try again later");
  });

  test("hands the catalog categories to Explore's category bar instead of drawing its own chip row", async () => {
    currentCatalog = {
      ...catalog([verifiedApp]),
      categories: ["Communication", "Design", "Developer tools", "Finance"],
    };
    const reported: Array<readonly string[]> = [];
    const container = await renderApps("/explore?type=apps", "", (categories) => reported.push(categories));

    expect(reported.at(-1)).toEqual(["Communication", "Design", "Developer tools", "Finance"]);
    expect(container.querySelector("[data-testid='explore-app-categories']")).toBeNull();
    expect(container.textContent).toContain("Use Awesomic from VS Code, Claude or Cursor");
    expect(container.textContent).not.toContain("Use Studio");
  });

  const oauthApp = (slug: string, displayName: string, state: "needs_sign_in" | "signed_in" | "unavailable") => ({
    ...teamServer(slug, displayName, "team_private"),
    installationId: `0f3b2c9e-6d4a-4f1b-9c2e-${slug.padEnd(12, "0").slice(0, 12)}`,
    createdBy: "teammate-1",
    scopeType: "team",
    userOauth: { issuerHost: "account.acme.example", resourceHost: "api.acme.example", state },
  });

  test("a custom OAuth app's row says Sign in, Signed in, or that it is not available for this account", async () => {
    currentMcpServers = [
      oauthApp("acme-wiki", "Acme Wiki", "needs_sign_in"),
      oauthApp("deals", "Acme Deals", "signed_in"),
      oauthApp("forum", "Acme Forum", "unavailable"),
    ];
    const container = await renderApps();
    const custom = container.querySelector("section[aria-labelledby='explore-custom-apps']");
    const rows = [...(custom?.querySelectorAll("li") ?? [])];
    const rowOf = (name: string) => rows.find((row) => row.textContent?.includes(name));

    expect(rowOf("Acme Wiki")?.querySelector("button[aria-label='Sign in to Acme Wiki']")?.textContent).toBe("Sign in");
    expect(rowOf("Acme Deals")?.textContent).toContain("Signed in");
    expect(rowOf("Acme Deals")?.querySelector("button[aria-label^='Sign in to']")).toBeNull();
    expect(rowOf("Acme Forum")?.textContent).toContain("Not available for your account");
    expect(rowOf("Acme Forum")?.querySelector("button[aria-label^='Sign in to']")).toBeNull();

    // Add to message on an app this person has not signed in to adds nothing.
    await act(async () =>
      [...(rowOf("Acme Wiki")?.querySelectorAll("button") ?? [])]
        .find((button) => button.textContent === "Add to message")
        ?.click(),
    );
    expect(useComposerAttachmentStore.getState().explore).toHaveLength(0);
    await act(async () =>
      [...(rowOf("Acme Deals")?.querySelectorAll("button") ?? [])]
        .find((button) => button.textContent === "Add to message")
        ?.click(),
    );
    expect(useComposerAttachmentStore.getState().explore[0]?.meta.installationId).toBe(
      oauthApp("deals", "Acme Deals", "signed_in").installationId,
    );
  });

  test("Sign in on a custom app starts its own chain and, in the desktop app, hands it to the browser with the code", async () => {
    currentShell = "desktop";
    const app = oauthApp("acme-wiki", "Acme Wiki", "needs_sign_in");
    currentMcpServers = [app];
    const container = await renderApps();
    const signIn = container.querySelector<HTMLButtonElement>("button[aria-label='Sign in to Acme Wiki']");
    await act(async () => {
      signIn?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(startCustomMcpOAuth).toHaveBeenCalledWith(app.installationId, "/apps");
    expect(startAppConnections).not.toHaveBeenCalled();
    expect(openInSystemBrowser).toHaveBeenCalledWith("https://connect.example.test/go?handoff=custom");
    expect(container.textContent).toContain("Finish signing in in your browser");
    expect(container.textContent).toContain("654321");
  });

  test("in the phone app without a hand-off, Sign in says so and never starts a chain", async () => {
    currentShell = "native";
    currentCatalog = { ...catalog([verifiedApp]), iosHandoffAvailable: false };
    const app = oauthApp("acme-wiki", "Acme Wiki", "needs_sign_in");
    currentMcpServers = [app];
    const container = await renderApps();
    const signIn = container.querySelector<HTMLButtonElement>("button[aria-label='Sign in to Acme Wiki']");
    await act(async () => {
      signIn?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Connecting apps from the phone app is coming soon");
    expect(startCustomMcpOAuth).not.toHaveBeenCalled();
    expect(openInSystemBrowser).not.toHaveBeenCalled();
  });

  test("coming back with done=<installation id> shows the strip once the person's sign-in is on record", async () => {
    const signedIn = oauthApp("deals", "Acme Deals", "signed_in");
    currentMcpServers = [signedIn];
    const container = await renderApps(`/explore?type=apps&done=${signedIn.installationId}`);
    const strip = container.querySelector("[role='status']");
    expect(strip?.textContent).toContain("1 connected");
    expect(strip?.textContent).toContain("Acme Deals is ready.");

    // The same outcome without a sign-in on record claims nothing.
    currentMcpServers = [oauthApp("deals", "Acme Deals", "needs_sign_in")];
    const unproven = await renderApps(`/explore?type=apps&done=${signedIn.installationId}`);
    expect(unproven.textContent).not.toContain("1 connected");

    // A failed sign-in names the app and offers to retry through its own chain.
    currentMcpServers = [oauthApp("deals", "Acme Deals", "needs_sign_in")];
    const failed = await renderApps(`/explore?type=apps&failed=${signedIn.installationId}`);
    expect(failed.querySelector("[role='status']")?.textContent).toContain("Acme Deals: not connected");
    const retry = [...failed.querySelectorAll("button")].find((button) => button.textContent === "Retry Acme Deals");
    await act(async () => {
      retry?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(startCustomMcpOAuth).toHaveBeenCalledWith(signedIn.installationId, "/apps");
  });

  test("a team app without a registry icon still shows a logo plate", async () => {
    currentMcpServers = [teamServer("team-linear", "Team Linear", "team_private")];
    const container = await renderApps();

    expect(container.textContent).toContain("Team Linear logo");
  });

  test("an agent-suggested app link opens the Add-app sheet prefilled, and closing it drops the link params", async () => {
    currentCanAddCustomApps = true;
    const link = "https://api.acme.example/v1/mcp";
    await renderApps(
      `/explore?type=apps&project=p-1&add_url=${encodeURIComponent(link)}&add_name=Acme%20Wiki&return_to=%2Ftasks%2Ft-1`,
    );
    expect(latestSheetProps?.prefill).toEqual({
      name: "Acme Wiki",
      serverUrl: link,
      host: "api.acme.example",
      returnTo: "/tasks/t-1",
    });

    await act(async () => {
      latestSheetProps?.onPrefillConsumed?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(currentSearch).toBe("?type=apps&project=p-1");
    expect(latestSheetProps?.prefill).toBeNull();
  });

  test("without a link the sheet gets no prefill, and a link is not read for someone who cannot add apps", async () => {
    currentCanAddCustomApps = true;
    await renderApps("/explore?type=apps");
    expect(latestSheetProps?.prefill).toBeNull();

    currentCanAddCustomApps = false;
    latestSheetProps = null;
    await renderApps("/explore?type=apps&add_url=https%3A%2F%2Fapi.acme.example%2Fv1%2Fmcp");
    expect(latestSheetProps).toBeNull();
    expect(currentSearch).toBe("?type=apps&add_url=https%3A%2F%2Fapi.acme.example%2Fv1%2Fmcp");
  });
});
