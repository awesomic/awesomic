import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const featuredItems = [
  {
    type: "made",
    ref: "project-1",
    title: "Launch page",
    subtitle: "A polished launch",
    preview: { kind: "image", url: "/launch.jpg", poster: null },
    author: null,
    authorPrivate: false,
    models: ["codex"],
    href: "/explore/p/project-1",
  },
  {
    type: "agent",
    ref: "claude-fable-5-1",
    title: "Fable 5.1",
    subtitle: "Fast creative work",
    preview: { kind: "none", url: null, poster: null },
    author: null,
    authorPrivate: false,
    models: [],
    href: "/explore/agents/claude-fable-5-1",
  },
  {
    type: "skill",
    ref: "skill-1",
    title: "Brand skill",
    subtitle: "Keeps the voice consistent",
    preview: { kind: "none", url: null, poster: null },
    author: null,
    authorPrivate: false,
    models: [],
    href: "/explore/skills/brand",
  },
  {
    type: "prompt",
    ref: "prompt-1",
    title: "Launch brief",
    subtitle: "Write the brief",
    preview: { kind: "video", url: "/skills/prompt-1/cover/clip.mp4", poster: "/skills/prompt-1/cover/still.webp" },
    author: null,
    authorPrivate: false,
    models: [],
    href: "/explore/prompts/prompt-1",
  },
  {
    type: "app",
    ref: "calendar",
    title: "Calendar",
    subtitle: "Plans meetings",
    preview: { kind: "logo", url: null, poster: null },
    author: null,
    authorPrivate: false,
    models: [],
    href: "/explore/apps/calendar",
  },
] as const;

let featuredResponse: { items: readonly unknown[]; fallback?: boolean } = { items: featuredItems };
let galleryFetches = 0;
/** Each Featured read takes the next queued answer, else `featuredResponse`. */
const queuedFeatured: Array<Promise<typeof featuredResponse>> = [];
mock.module("@/api/explore", () => ({
  fetchExploreFeatured: async () => queuedFeatured.shift() ?? featuredResponse,
}));
mock.module("@/api/gallery", () => ({
  fetchGalleryItem: async (ref: string) => {
    galleryFetches += 1;
    return {
      item: {
        id: ref,
        title: ref === "project-1" ? "Launch page" : ref,
        category: "landing-page",
        thumbnailUrl: "/launch.jpg",
        accessType: "free",
        sortOrder: 0,
        createdAt: "2026-10-16T00:00:00Z",
      },
    };
  },
}));
mock.module("@/components/gallery/GalleryCard", () => ({
  GalleryCard: ({ item }: { item: { title: string } }) => <article data-featured-project>{item.title}</article>,
}));
mock.module("@/components/ui", () => ({
  Button: () => <button type="button" />,
  Card: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Skeleton: () => <div />,
}));
mock.module("../ExploreEmpty", () => ({ ExploreEmpty: () => <div data-empty /> }));
mock.module("@/components/awesomic/AwesomicUnlock", () => ({ AwesomicUnlock: () => null }));
mock.module("../ExploreRow", () => ({
  ExploreRow: ({ title, media, onUse }: { title: string; media: React.ReactNode; onUse: () => void }) => (
    <li data-featured-row>
      {media}
      {title}
      <button type="button" data-use={title} onClick={onUse} />
    </li>
  ),
}));
const queued: Array<{ ref: string; connected: boolean | undefined; appKind?: string; installationId?: string | null }> =
  [];
// The readiness rule stays real: only the queueing is observed.
const { mcpAppReady } = await import("../../../lib/explore-cards");
mock.module("@/lib/explore-cards", () => ({
  mcpAppReady,
  queueExploreCard: (card: { ref: string }, options: { connected?: boolean } = {}) => {
    queued.push({ ref: card.ref, connected: options.connected });
    return true;
  },
  queueExploreAttachment: (attachment: {
    ref: string;
    meta: { connected?: boolean; appKind?: string; installationId?: string | null };
  }) => {
    queued.push({
      ref: attachment.ref,
      connected: attachment.meta.connected,
      appKind: attachment.meta.appKind,
      installationId: attachment.meta.installationId,
    });
    return "added";
  },
}));
let catalogApps: Array<{ toolkit: string; connectKind: string; connectsVia: string }> = [];
mock.module("@/api/apps", () => ({
  getAppsCatalog: async () => ({ enabled: true, verified: [], apps: catalogApps }),
}));
let mcpServer: Record<string, unknown> | null = null;
mock.module("@/api/mcp", () => ({
  getMcpServer: async () => {
    if (!mcpServer) throw new Error("not found");
    return { server: mcpServer };
  },
}));
mock.module("@/hooks/use-personal-apps", () => ({
  useAppConnections: () => ({ connections: [{ toolkit: "calendar", status: "active" }] }),
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: { user: { id: string } }) => unknown) => select({ user: { id: "viewer" } }),
}));
mock.module("@/lib/agent-models", () => ({ getAgentProviderForModel: () => "claude" }));
mock.module("@/lib/trend-models", () => ({
  resolveTrendModel: (id: string) => ({
    Logo: id === "claude-code" ? () => <svg data-provider-logo="claude" /> : undefined,
  }),
}));
mock.module("@/lib/new-task-prompt-events", () => ({
  dispatchNewTaskModelPick: () => undefined,
  dispatchNewTaskPromptFocus: () => undefined,
}));
mock.module("react-router-dom", () => ({
  Link: ({ to, children, ...props }: { to: string; children?: React.ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useLocation: () => ({ pathname: "/explore", search: "" }),
  useNavigate: () => () => undefined,
}));

const { ExploreFeatured } = await import("../ExploreFeatured");
const { useGalleryStore } = await import("@/stores/gallery-store");

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  featuredResponse = { items: featuredItems };
});

afterAll(() => mock.restore());

describe("ExploreFeatured", () => {
  test("renders real project cards first, then one mixed compact grid without per-type headings", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      SVGElement: dom.window.SVGElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);

    await act(async () => root?.render(<ExploreFeatured />));

    const project = container.querySelector("[data-featured-project]");
    const rows = [...container.querySelectorAll("[data-featured-row]")];
    expect(project?.textContent).toBe("Launch page");
    expect(rows.map((row) => row.textContent)).toEqual(["Fable 5.1", "Brand skill", "Launch brief", "Calendar"]);
    // A skill without a cover keeps its icon; a prompt with a clip cover shows the clip's still.
    expect(rows[1]?.querySelector("img")).toBeNull();
    expect(rows[2]?.querySelector("img")?.getAttribute("src")).toBe("/api/skills/prompt-1/cover/still.webp");
    expect(rows[0]?.querySelector('[data-provider-logo="claude"]')).not.toBeNull();
    expect([...container.querySelectorAll("ul")].map((list) => list.getAttribute("aria-label"))).toEqual([
      "Featured projects",
      "Featured catalog items",
    ]);
    expect(container.querySelectorAll("h3")).toHaveLength(0);
    expect(container.textContent).not.toContain("See all");
  });
  test("shows every featured project in the curated order, not only the first six", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document: dom.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
    const made = Array.from({ length: 9 }, (_, index) => ({
      ...featuredItems[0],
      ref: `work-${index + 1}`,
      href: `/explore/p/work-${index + 1}`,
    }));
    featuredResponse = { items: made };
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);

    await act(async () => root?.render(<ExploreFeatured />));

    expect([...container.querySelectorAll("[data-featured-project]")].map((card) => card.textContent)).toEqual(
      made.map((item) => item.ref),
    );
  });
  test("an empty curated list shows Trending on Awesomic from public fields only, opening other origins in a new tab", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      SVGElement: dom.window.SVGElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    featuredResponse = {
      fallback: true,
      items: [
        {
          type: "made",
          ref: "trend-1",
          title: "Root ad",
          subtitle: null,
          preview: {
            kind: "video",
            url: "https://studio.example.com/api/trends/trend-1/uploads/clip.mp4",
            poster: "https://studio.example.com/api/trends/trend-1/uploads/still.webp",
          },
          author: { id: "a-1", displayName: "Alex Post", avatarUrl: null, profileUrl: null },
          authorPrivate: false,
          models: [],
          href: "https://studio.example.com/explore/p/trend-1",
          category: "ai-agents",
          categoryLabel: "AI agents",
        },
        {
          type: "made",
          ref: "trend-2",
          title: "Local trend",
          subtitle: null,
          preview: { kind: "image", url: "/trends/trend-2/uploads/still.webp", poster: null },
          author: null,
          authorPrivate: false,
          models: [],
          href: "/explore/p/trend-2",
          category: null,
        },
      ],
    };
    galleryFetches = 0;
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => root?.render(<ExploreFeatured />));

    expect(container.querySelector("h3")?.textContent).toBe("Trending on Awesomic");
    expect(container.textContent).toContain("Featured picks coming soon");
    expect(container.querySelector("[data-empty]")).toBeNull();
    expect(galleryFetches).toBe(0);
    const remote = container.querySelector('[data-fallback-trend="trend-1"]');
    expect(remote?.getAttribute("href")).toBe("https://studio.example.com/explore/p/trend-1");
    expect(remote?.getAttribute("target")).toBe("_blank");
    expect(remote?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(remote?.querySelector("img")?.getAttribute("src")).toBe(
      "https://studio.example.com/api/trends/trend-1/uploads/still.webp",
    );
    expect(remote?.textContent).toContain("Alex Post · AI agents");
    const local = container.querySelector('[data-fallback-trend="trend-2"]');
    expect(local?.getAttribute("href")).toBe("/explore/p/trend-2");
    expect(local?.getAttribute("target")).toBeNull();
    expect(local?.querySelector("img")?.getAttribute("src")).toBe("/api/trends/trend-2/uploads/still.webp");
  });

  test("a block refetches the mounted Featured list, so the creator's work leaves without a reload", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      SVGElement: dom.window.SVGElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const trend = (ref: string) => ({
      type: "made",
      ref,
      title: ref,
      subtitle: null,
      preview: { kind: "none", url: null, poster: null },
      author: null,
      authorPrivate: false,
      models: [],
      href: `/explore/p/${ref}`,
      category: null,
    });
    featuredResponse = { fallback: true, items: [trend("kept-trend"), trend("blocked-trend")] };
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => root?.render(<ExploreFeatured />));
    const shown = () => [...container.querySelectorAll("[data-fallback-trend]")].map((card) => card.textContent);
    expect(shown()).toEqual(["kept-trend", "blocked-trend"]);

    // The server now leaves the blocked creator out; the block's cache reset makes Featured ask again.
    featuredResponse = { fallback: true, items: [trend("kept-trend")] };
    await act(async () => useGalleryStore.getState().forgetPublicLists());

    expect(shown()).toEqual(["kept-trend"]);
  });

  test("a slow Featured answer from before the block never brings the blocked creator's work back", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      SVGElement: dom.window.SVGElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const trend = (ref: string) => ({
      type: "made",
      ref,
      title: ref,
      subtitle: null,
      preview: { kind: "none", url: null, poster: null },
      author: null,
      authorPrivate: false,
      models: [],
      href: `/explore/p/${ref}`,
      category: null,
    });
    let answerBeforeBlock: (value: typeof featuredResponse) => void = () => undefined;
    queuedFeatured.push(
      new Promise((resolve) => {
        answerBeforeBlock = resolve;
      }),
    );
    featuredResponse = { fallback: true, items: [trend("kept-trend")] };
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => root?.render(<ExploreFeatured />));
    await act(async () => useGalleryStore.getState().forgetPublicLists());
    const shown = () => [...container.querySelectorAll("[data-fallback-trend]")].map((card) => card.textContent);
    expect(shown()).toEqual(["kept-trend"]);

    await act(async () => answerBeforeBlock({ fallback: true, items: [trend("kept-trend"), trend("blocked-trend")] }));

    expect(shown()).toEqual(["kept-trend"]);
  });

  async function renderAndUseCalendar(): Promise<void> {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      SVGElement: dom.window.SVGElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);
    await act(async () => root?.render(<ExploreFeatured />));
    queued.length = 0;
    const use = container.querySelector('[data-use="Calendar"]') as unknown as { click: () => void } | null;
    await act(async () => {
      use?.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  test("queues an already-connected Featured sign-in app as ready instead of blocking Send", async () => {
    catalogApps = [{ toolkit: "calendar", connectKind: "oauth", connectsVia: "partner" }];
    mcpServer = null;
    await renderAndUseCalendar();
    expect(queued).toEqual([{ ref: "calendar", connected: true }]);
  });

  test("treats a Featured app that needs no sign-in as ready", async () => {
    catalogApps = [
      { toolkit: "other", connectKind: "none", connectsVia: "partner" },
      { toolkit: "calendar", connectKind: "none", connectsVia: "partner" },
    ];
    mcpServer = null;
    await renderAndUseCalendar();
    expect(queued).toEqual([{ ref: "calendar", connected: true }]);
  });

  test("queues a Featured team app with its installation id so it reaches the message", async () => {
    catalogApps = [];
    mcpServer = {
      id: "server-1",
      slug: "team-calendar",
      displayName: "Calendar",
      installed: true,
      connected: true,
      installationId: "inst-1",
    };
    await renderAndUseCalendar();
    expect(queued).toEqual([{ ref: "mcp:team-calendar", connected: true, appKind: "mcp", installationId: "inst-1" }]);
  });
});
