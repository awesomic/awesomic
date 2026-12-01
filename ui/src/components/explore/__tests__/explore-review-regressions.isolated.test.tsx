import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const app = {
  toolkit: "figma",
  name: "Figma",
  description: "Inspect design files.",
  logoUrl: "/apps/logos/figma",
  categories: ["Design"],
  trust: "verified",
  connectKind: "oauth",
  connectsVia: "partner",
  signInLabel: "Sign in with Figma",
  capabilities: [{ label: "Inspect files" }],
  spendsMoney: false,
};
const activeConnection = {
  id: "connection-1",
  toolkit: "figma",
  name: "Work Figma",
  logoUrl: "/apps/logos/figma",
  trust: "verified",
  accountLabel: "designer@example.test",
  status: "active",
  enabled: true,
  createdAt: "2026-10-16T00:00:00.000Z",
  lastUsedAt: null,
};
const skill = { id: "skill-1", slug: "launch-review", name: "Launch review" };
const authState = { user: { id: "user-1", teamId: "team-1", teamRole: "admin" } };

let hookConnections: (typeof activeConnection)[] = [];
type Connections = (typeof activeConnection)[];
const connectionUpdates: Array<(rows: Connections) => Connections> = [];
const removeAppConnection = mock(async (_connection: { id: string }) => true);
let listedConnections: (typeof activeConnection)[] = [];
let listedBindings: Array<{ teamId: string; scopeType: "user" | "project" | "task" | "team"; scopeId: string }> = [];
let latestConnectCardProps: {
  onAdd: (scope: { type: "user" | "team" } | { type: "project"; id: string; name: string }) => void;
  onRemove?: () => void;
  addedScope?: string | null;
} | null = null;

const getAppsCatalog = mock(async () => ({
  enabled: true,
  verified: [app],
  firstParty: [],
  presets: [],
  comingSoon: [],
  connectionPriceNote: null,
  iosHandoffAvailable: true,
  categories: ["Design"],
  apps: [app],
  total: 1,
  nextCursor: null,
}));
const listAppConnections = mock(async () => ({ connections: listedConnections, unfinished: [] }));
const setAppScope = mock(async () => undefined);
const bindSkill = mock(async () => ({ skill }));
const unbindSkill = mock(async () => ({ skill }));
const listSkillBindings = mock(async () => ({ bindings: listedBindings }));
const toast = Object.assign(
  mock(() => undefined),
  {
    error: mock(() => undefined),
    success: mock(() => undefined),
  },
);

mock.module("sonner", () => ({ toast }));
mock.module("@/api/apps", () => ({
  getAppsCatalog,
  listAppConnections,
  setAppScope,
  startAppConnections: async () => ({ firstUrl: "https://connect.example.test", openExternally: true }),
}));
mock.module("@/hooks/use-editable-projects", () => ({
  useEditableProjectPicker: () => ({
    projects: [{ id: "project-1", name: "Launch" }],
    error: null,
    retry: () => undefined,
  }),
}));
mock.module("@/api/skills", () => ({
  getSkill: async () => skill,
  getSkillFiles: async () => ({ skillId: skill.id, slug: skill.slug, entrypoint: null, files: [] }),
  bindSkill,
  unbindSkill,
  listSkillBindings,
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (selector: (state: typeof authState) => unknown) => selector(authState),
}));
mock.module("@/stores/project-store", () => ({
  useProjectStore: (selector: (state: { activeProjectId: string }) => unknown) =>
    selector({ activeProjectId: "project-1" }),
}));
mock.module("@/hooks/use-personal-apps", () => ({
  useGithubAppConnection: () => ({ status: null, state: null, refresh: async () => undefined }),
  startFirstPartySignIn: () => undefined,
  currentAppsShell: () => "desktop",
  openInSystemBrowser: () => undefined,
  notifyAppConnectionsChanged: () => undefined,
  switchAppConnection: async () => true,
  removeAppConnection,
  useAppConnections: () => ({
    connections: hookConnections,
    unfinished: [],
    loaded: true,
    error: null,
    refresh: async () => undefined,
    update: (change: (rows: Connections) => Connections) => connectionUpdates.push(change),
  }),
}));
mock.module("@/components/ui", () => ({
  Alert: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  Dialog: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Skeleton: () => <div>Loading</div>,
}));
mock.module(new URL("../../connect/ConnectCard.tsx", import.meta.url).pathname, () => ({
  ConnectCard: (props: typeof latestConnectCardProps) => {
    latestConnectCardProps = props;
    return (
      <div>
        <button type="button" onClick={() => props?.onAdd({ type: "team" })}>
          Change to team
        </button>
        <button type="button" onClick={props?.onRemove}>
          Remove
        </button>
      </div>
    );
  },
}));
mock.module("@/components/explore/detail/AppDetailBody", () => ({
  AppDetailBody: ({
    app: detailApp,
    onConnect,
    onRemove,
    attachment,
    manage,
  }: {
    app: { connected: boolean; connectionLabel?: string };
    onConnect?: () => void;
    onRemove?: () => void;
    attachment?: { meta: { appKind?: string } };
    manage?: ReactNode;
  }) => (
    <div data-chip-kind={attachment?.meta.appKind ?? "composio"} data-can-add={onConnect ? "yes" : "no"}>
      {manage}
      <p>{detailApp.connected ? (detailApp.connectionLabel ?? "Connected") : "Not connected"}</p>
      <button type="button" onClick={onConnect}>
        {detailApp.connected ? "Use in message" : "Add"}
      </button>
      {onRemove ? (
        <button type="button" onClick={onRemove}>
          Remove
        </button>
      ) : null}
    </div>
  ),
}));
mock.module("@/components/explore/detail/ExploreDetailDialog", () => ({
  ExploreDetailDialog: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
mock.module("@/components/agent-tools/McpToolDetailBody", () => ({ McpToolDetailBody: () => null }));
let latestInstallSheet: { onToolChange: (tool: Record<string, unknown>) => void } | null = null;
mock.module("@/components/agent-tools/InstallAgentToolSheet", () => ({
  InstallAgentToolSheet: (props: { onToolChange: (tool: Record<string, unknown>) => void }) => {
    latestInstallSheet = props;
    return null;
  },
}));
const mcpServers: Record<string, Record<string, unknown>> = {};
const realMcp = await import("../../../api/mcp");
mock.module("@/api/mcp", () => ({
  ...realMcp,
  getMcpServer: async (key: string) => {
    const server = mcpServers[key];
    if (!server) throw new Error("not found");
    return { server };
  },
}));
mock.module("@/components/agent-tools/GithubPersonalConnection", () => ({ GithubConnectionControl: () => null }));
mock.module("@/components/explore/detail/AgentDetailBody", () => ({ AgentDetailBody: () => null }));
mock.module("@/components/explore/detail/PromptDetailBody", () => ({ PromptDetailBody: () => null }));
mock.module("@/components/gallery/TrendDetailBody", () => ({ TrendDetailBody: () => null }));
mock.module("@/components/skills/SkillDetailView", () => ({ SkillDetailView: () => null }));

const { ExploreDetailRoute } = await import("../ExploreDetailRoute");
const { ComposerConnectDialogHost } = await import("../../connect/ComposerConnectDialogHost");
const { SkillConnectDialog } = await import("../../connect/ConnectDialog");
const { CopyGalleryDesignButton } = await import("../../gallery/copy-gallery-design-button");
const { EXPLORE_CONNECT_REQUEST_EVENT } = await import("../../prompt/use-explore-attachments");
const { readPendingAppConnectScope, writePendingAppConnectScope } = await import("../../../lib/connect-return-to");
const { useComposerAttachmentStore } = await import("../../../stores/composer-attachment-store");

let root: Root | null = null;

function setupDom() {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    SVGElement: dom.window.SVGElement,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return { container, window: dom.window };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  hookConnections = [];
  removeAppConnection.mockClear();
  listedConnections = [];
  listedBindings = [];
  latestConnectCardProps = null;
  getAppsCatalog.mockClear();
  listAppConnections.mockClear();
  setAppScope.mockClear();
  bindSkill.mockClear();
  bindSkill.mockImplementation(async () => ({ skill }));
  unbindSkill.mockClear();
  listSkillBindings.mockClear();
  toast.mockClear();
  toast.error.mockClear();
  toast.success.mockClear();
  useComposerAttachmentStore.setState({ explore: [] });
});

afterAll(() => mock.restore());

describe("Explore review regressions", () => {
  test("the app detail Add action opens connect and an active connection is shown", async () => {
    const { container, window } = setupDom();
    let requestedToolkit: string | null = null;
    window.addEventListener(EXPLORE_CONNECT_REQUEST_EVENT, (event) => {
      requestedToolkit = (event as CustomEvent<{ ref: string }>).detail.ref;
    });
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/explore/apps/figma"]}>
          <ExploreDetailRoute />
        </MemoryRouter>,
      );
      await flush();
    });

    const add = [...container.querySelectorAll("button")].find((button) => button.textContent === "Add");
    await act(async () => add?.click());
    expect(requestedToolkit).toBe("figma");
    expect(container.textContent).toContain("Not connected");

    act(() => root?.unmount());
    root = null;
    hookConnections = [activeConnection];
    const connectedDom = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/explore/apps/figma"]}>
          <ExploreDetailRoute />
        </MemoryRouter>,
      );
      await flush();
    });
    expect(connectedDom.container.textContent).toContain("designer@example.test");
    expect(connectedDom.container.textContent).not.toContain("Work Figma");
    expect(connectedDom.container.textContent).toContain("Use in message");
  });

  test("Remove signs out the picked connection, drops it at once, and puts it back when removing fails", async () => {
    hookConnections = [activeConnection];
    const removeOn = async () => {
      connectionUpdates.length = 0;
      const { container } = setupDom();
      await act(async () => {
        root?.render(
          <MemoryRouter initialEntries={["/explore/apps/figma"]}>
            <ExploreDetailRoute />
          </MemoryRouter>,
        );
        await flush();
      });
      const remove = [...container.querySelectorAll("button")].find((button) => button.textContent === "Remove");
      await act(async () => remove?.click());
      act(() => root?.unmount());
      root = null;
      return connectionUpdates.reduce((rows, change) => change(rows), [activeConnection] as Connections);
    };

    expect(await removeOn()).toEqual([]);
    expect(removeAppConnection).toHaveBeenCalledWith(activeConnection);
    expect(connectionUpdates).toHaveLength(1);

    removeAppConnection.mockImplementationOnce(async () => false);
    expect(await removeOn()).toEqual([activeConnection]);

    hookConnections = [];
    const { container } = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/explore/apps/figma"]}>
          <ExploreDetailRoute />
        </MemoryRouter>,
      );
      await flush();
    });
    expect([...container.querySelectorAll("button")].some((button) => button.textContent === "Remove")).toBe(false);

    // GitHub connects through Awesomic's own app and keeps its own controls: no Remove for a Composio row of it.
    act(() => root?.unmount());
    root = null;
    const github = { ...app, toolkit: "github", name: "GitHub", connectsVia: "github_app" };
    getAppsCatalog.mockImplementationOnce(async () => ({
      ...(await getAppsCatalog()),
      verified: [],
      firstParty: [github],
      apps: [],
    }));
    hookConnections = [{ ...activeConnection, toolkit: "github", name: "GitHub" }];
    const githubDom = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/explore/apps/github"]}>
          <ExploreDetailRoute />
        </MemoryRouter>,
      );
      await flush();
    });
    // The Composio path would show that row's account and a Remove; GitHub's own page shows neither.
    expect(githubDom.container.textContent).not.toContain("designer@example.test");
    expect([...githubDom.container.querySelectorAll("button")].some((button) => button.textContent === "Remove")).toBe(
      false,
    );
  });

  const ourCatalog = (toolkit: string, name: string, connectKind = "none") => {
    const entry = { ...app, toolkit, name, connectKind, connectsVia: "mcp" };
    getAppsCatalog.mockImplementationOnce(async () => ({
      ...(await getAppsCatalog()),
      verified: [],
      firstParty: [entry],
      apps: [entry],
    }));
  };
  const renderDetail = async (path: string) => {
    const dom = setupDom();
    function CurrentUrl() {
      const location = useLocation();
      return <output>{location.pathname}</output>;
    }
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={[path]}>
          <ExploreDetailRoute />
          <CurrentUrl />
        </MemoryRouter>,
      );
      // The catalog entry first, then the app's own record.
      await flush();
      await flush();
    });
    return dom.container;
  };

  test("our Browser opens the same detail page, built in, with its own chip and nothing to manage", async () => {
    mcpServers.browser = {
      id: "server-browser",
      slug: "browser",
      displayName: "Browser",
      sourceKind: "system",
      installed: false,
      connected: false,
      installationId: null,
      registryMetadata: {},
    };
    // Queued from Try asking before the app's record arrived: it must not keep blocking Send.
    useComposerAttachmentStore.getState().queue({
      kind: "app",
      ref: "mcp:browser",
      title: "Browser",
      preview: { kind: "none", url: null, poster: null },
      meta: { connected: false, appKind: "mcp", installationId: null, href: "/explore/apps/browser" },
    });
    ourCatalog("browser", "Browser");
    const container = await renderDetail("/explore/apps/browser");
    expect(useComposerAttachmentStore.getState().explore[0]?.meta.connected).toBe(true);

    expect(container.textContent).toContain("Built in");
    expect(container.textContent).toContain("Use in message");
    expect(container.querySelector("[data-chip-kind]")?.getAttribute("data-chip-kind")).toBe("mcp");
    expect(container.querySelector("[data-can-add]")?.getAttribute("data-can-add")).toBe("no");
  });

  test("Ordinal signed out asks to sign in; signed in, adding it readies the chip that waited", async () => {
    mcpServers.ordinal = {
      id: "server-ordinal",
      slug: "ordinal",
      displayName: "Ordinal",
      sourceKind: "verified_remote",
      installed: false,
      connected: false,
      installationId: null,
      registryMetadata: {},
    };
    const user = authState.user;
    Object.assign(authState, { user: null });
    try {
      ourCatalog("ordinal", "Ordinal", "oauth");
      const signedOut = await renderDetail("/explore/apps/ordinal");
      expect(signedOut.textContent).toContain("Not connected");
      const add = [...signedOut.querySelectorAll("button")].find((button) => button.textContent === "Add");
      await act(async () => add?.click());
      expect(signedOut.querySelector("output")?.textContent).toBe("/login");
    } finally {
      Object.assign(authState, { user });
    }

    act(() => root?.unmount());
    root = null;
    useComposerAttachmentStore.getState().queue({
      kind: "app",
      ref: "mcp:ordinal",
      title: "Ordinal",
      preview: { kind: "none", url: null, poster: null },
      meta: { connected: false, appKind: "mcp", installationId: null, href: "/explore/apps/ordinal" },
    });
    ourCatalog("ordinal", "Ordinal", "oauth");
    await renderDetail("/explore/apps/ordinal");
    await act(async () =>
      latestInstallSheet?.onToolChange({
        ...mcpServers.ordinal,
        installed: true,
        connected: true,
        installationId: "installation-ordinal",
      }),
    );
    expect(useComposerAttachmentStore.getState().explore[0]?.meta).toMatchObject({
      connected: true,
      installationId: "installation-ordinal",
    });
  });

  test("a waiting chip of our own app opens its Explore page, never the partner's connect dialog", async () => {
    const { container, window } = setupDom();
    function CurrentUrl() {
      const location = useLocation();
      return <output>{location.pathname}</output>;
    }
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/new"]}>
          <ComposerConnectDialogHost />
          <CurrentUrl />
        </MemoryRouter>,
      );
      await flush();
    });
    await act(async () => {
      window.dispatchEvent(
        new window.CustomEvent(EXPLORE_CONNECT_REQUEST_EVENT, {
          detail: {
            kind: "app",
            ref: "server-ordinal",
            title: "Ordinal",
            preview: { kind: "none", url: null, poster: null },
            meta: { connected: false, appKind: "mcp", installationId: null, href: "/explore/apps/ordinal" },
          },
        }),
      );
      await flush();
    });

    expect(container.querySelector("output")?.textContent).toBe("/explore/apps/ordinal");
    expect(getAppsCatalog).not.toHaveBeenCalled();
    expect(latestConnectCardProps).toBeNull();
  });

  test("focus re-checks pending OAuth once, writes its scope, and readies the chip", async () => {
    const { window } = setupDom();
    writePendingAppConnectScope("figma", { type: "team" });
    useComposerAttachmentStore.setState({
      explore: [
        {
          kind: "app",
          ref: "figma",
          title: "Figma",
          preview: { kind: "logo", url: app.logoUrl, poster: null },
          meta: { appKind: "composio", connected: false },
        },
      ],
    });
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/new"]}>
          <ComposerConnectDialogHost />
        </MemoryRouter>,
      );
      await flush();
    });

    listedConnections = [activeConnection];
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
      await flush();
      document.dispatchEvent(new window.Event("visibilitychange"));
      await flush();
    });

    expect(setAppScope).toHaveBeenCalledTimes(1);
    expect(setAppScope).toHaveBeenCalledWith({ toolkit: "figma", scopeType: "team", scopeId: "team-1" });
    expect(useComposerAttachmentStore.getState().explore[0]?.meta).toMatchObject({
      connected: true,
      installationId: "connection-1",
    });
  });

  test("a failed sign-in back in a project shows one error, cleans the URL and drops the pending scope", async () => {
    const { container } = setupDom();
    writePendingAppConnectScope("gmail", { type: "user" });
    function CurrentUrl() {
      const location = useLocation();
      return <output>{`${location.pathname}${location.search}`}</output>;
    }
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/project/x?tab=files&failed=gmail&reason=expired"]}>
          <ComposerConnectDialogHost />
          <CurrentUrl />
        </MemoryRouter>,
      );
      await flush();
    });

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error.mock.calls[0]?.[0]).toBe("Gmail wasn't connected — the sign-in took too long. Try again.");
    expect(container.querySelector("output")?.textContent).toBe("/project/x?tab=files");
    expect(readPendingAppConnectScope()).toBeNull();
  });

  test("skill Remove changes only the editable binding and a failed Change restores it", async () => {
    setupDom();
    listedBindings = [
      { teamId: "team-1", scopeType: "project", scopeId: "project-other" },
      { teamId: "team-1", scopeType: "task", scopeId: "task-1" },
      { teamId: "team-1", scopeType: "project", scopeId: "project-1" },
    ];
    const changed = mock((_latest: unknown, _ready: boolean) => undefined);
    await act(async () => {
      root?.render(
        <SkillConnectDialog
          skill={skill as never}
          open
          onOpenChange={() => undefined}
          projectId="project-1"
          onChanged={changed}
        />,
      );
      await flush();
    });

    expect(latestConnectCardProps?.addedScope).toBe("Launch");

    await act(async () => {
      latestConnectCardProps?.onRemove?.();
      await flush();
    });
    expect(unbindSkill.mock.calls).toEqual([["launch-review", "project", "project-1"]]);
    expect(bindSkill).not.toHaveBeenCalled();
    expect(changed).toHaveBeenLastCalledWith(skill, false);

    unbindSkill.mockClear();
    bindSkill.mockImplementationOnce(async () => {
      throw new Error("team bind failed");
    });
    await act(async () => {
      latestConnectCardProps?.onAdd({ type: "team" });
      await flush();
    });
    expect(unbindSkill.mock.calls).toEqual([["launch-review", "project", "project-1"]]);
    expect(bindSkill.mock.calls).toEqual([
      ["launch-review", "team", null],
      ["launch-review", "project", "project-1"],
    ]);
    expect(unbindSkill.mock.calls.flat()).not.toContain("project-other");
    expect(unbindSkill.mock.calls.flat()).not.toContain("task-1");
  });

  test("the shared Remix action queues a project chip before returning to Explore", async () => {
    const { container } = setupDom();
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/showcase/project-1"]}>
          <CopyGalleryDesignButton
            item={{
              id: "project-1",
              title: "Editorial launch",
              coverVideoUrl: "/cover.mp4",
              coverPosterUrl: "/poster.jpg",
              thumbnailUrl: "/cover.jpg",
            }}
          />
        </MemoryRouter>,
      );
    });

    const remix = [...container.querySelectorAll("button")].find((button) => button.textContent?.includes("Remix"));
    await act(async () => remix?.click());
    expect(useComposerAttachmentStore.getState().explore).toEqual([
      {
        kind: "project",
        ref: "project-1",
        title: "Editorial launch",
        preview: { kind: "video", url: "/cover.mp4", poster: "/poster.jpg" },
        meta: { href: "/explore/p/project-1" },
      },
    ]);
  });
});
