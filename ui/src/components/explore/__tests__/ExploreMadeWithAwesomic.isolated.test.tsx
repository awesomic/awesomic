import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, cloneElement, createContext, type ReactElement, type ReactNode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider, useLocation, useNavigationType } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

/** Gallery API answers each test sets; every request is recorded. */
const requests: Array<{ name: string; args: unknown[] }> = [];
let publishedAnswer: () => Promise<unknown> = async () => ({ items: [], total: 0 });
let sectionsAnswer: () => Promise<unknown> = async () => ({ sections: [] });
let itemAnswer: (id: string) => Promise<unknown> = async (id) => ({ item: card(id) });

function card(id: string) {
  return {
    id,
    title: `Trend ${id}`,
    category: "apps",
    thumbnailUrl: null,
    accessType: "free",
    sortOrder: 0,
    createdAt: "x",
  };
}

const realGallery = await import("@/api/gallery");
mock.module("@/api/gallery", () => ({
  ...realGallery,
  fetchPublished: (...args: unknown[]) => {
    requests.push({ name: "fetchPublished", args });
    return publishedAnswer();
  },
  fetchTrendSections: (...args: unknown[]) => {
    requests.push({ name: "fetchTrendSections", args });
    return sectionsAnswer();
  },
  fetchLikedTrends: (...args: unknown[]) => {
    requests.push({ name: "fetchLikedTrends", args });
    return Promise.resolve({ items: [], total: 0 });
  },
  fetchGalleryItem: (id: string) => {
    requests.push({ name: "fetchGalleryItem", args: [id] });
    return itemAnswer(id);
  },
}));

const queued: Array<{ ref: string }> = [];
const realCards = await import("@/lib/explore-cards");
mock.module("@/lib/explore-cards", () => ({
  ...realCards,
  queueExploreAttachment: (attachment: { ref: string }) => {
    queued.push(attachment);
    return "added";
  },
}));

const toasts: string[] = [];
const realSonner = await import("sonner");
mock.module("sonner", () => ({
  ...realSonner,
  toast: Object.assign(() => {}, { success: () => {}, error: (message: string) => toasts.push(message) }),
}));

let signedIn = true;
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: signedIn ? { id: "viewer", role: "user" } : null, isLoading: false }),
}));
mock.module("@/lib/trends-submit", () => ({ useTrendsSubmitEnabled: () => false }));

// The card and the curated blocks have their own suites; here they only show what they were given.
mock.module("../explore-trend-card", () => ({
  CatalogIcon: () => null,
  TrendCard: ({ item }: { item: { title: string } }) => <article data-card>{item.title}</article>,
}));
const sectionsProps: Array<{ error: string | null; onRetry: () => void }> = [];
mock.module("@/components/gallery/trends-category-sections", () => ({
  TrendsCategorySections: (props: { error: string | null; onRetry: () => void }) => {
    sectionsProps.push(props);
    return <div data-sections>{props.error ?? "blocks"}</div>;
  },
}));

// Maia primitives as plain elements: a toggle group is buttons that report their value.
const Toggle = createContext<(value: string) => void>(() => {});
mock.module("@/components/maia/toggle-group", () => ({
  ToggleGroup: ({
    children,
    onValueChange,
    "aria-label": label,
  }: {
    children: ReactNode;
    onValueChange: (next: string[]) => void;
    "aria-label": string;
  }) => (
    <Toggle.Provider value={(value) => onValueChange([value])}>
      <div role="group" aria-label={label}>
        {children}
      </div>
    </Toggle.Provider>
  ),
  ToggleGroupItem: function Item({ value, children }: { value: string; children: ReactNode }) {
    const pick = useContext(Toggle);
    return (
      <button type="button" data-chip={value} onClick={() => pick(value)}>
        {children}
      </button>
    );
  },
}));
const Plain = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("@/components/maia/card", () => ({
  Card: Plain,
  CardHeader: Plain,
  CardTitle: Plain,
  CardDescription: Plain,
  CardFooter: Plain,
  CardAction: Plain,
}));
mock.module("@/components/maia/button", () => ({
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));
mock.module("@/components/maia/badge", () => ({
  Badge: ({ children, render }: { children?: ReactNode; render?: ReactElement }) =>
    render ? cloneElement(render, {}, children) : <span>{children}</span>,
}));
mock.module("@/components/maia/select", () => ({
  Select: () => null,
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));
mock.module("@/components/maia/dropdown-menu", () => ({
  DropdownMenu: () => null,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuTrigger: () => null,
}));
mock.module("@/components/maia/skeleton", () => ({ Skeleton: () => <div data-skeleton /> }));

const { ExploreMadeWithAwesomic } = await import("../ExploreMadeWithAwesomic");
const { useTrendCopyParam } = await import("../use-trend-copy-param");
const { useGalleryStore } = await import("@/stores/gallery-store");
const { STORAGE_KEYS } = await import("@/lib/storage-keys");

let root: Root | null = null;
let entries = 0;
let container: HTMLElement;
let seen: { search: string; action: string } = { search: "", action: "" };

function Probe({ children }: { children: ReactNode }) {
  const location = useLocation();
  seen = { search: location.search, action: useNavigationType() };
  return <>{children}</>;
}

/** Mounts the section only on Made with Awesomic, as the catalog does. */
function OnlyOnMade() {
  const location = useLocation();
  return new URLSearchParams(location.search).get("type") === "made" ? <ExploreMadeWithAwesomic /> : null;
}

function CopyProbe({ sessionSettled = true }: { sessionSettled?: boolean }) {
  useTrendCopyParam(sessionSettled);
  return null;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });

async function open(search: string, node: ReactNode = <ExploreMadeWithAwesomic />) {
  const router = createMemoryRouter([{ path: "/explore", element: <Probe>{node}</Probe> }], {
    // Each test arrives on its own history entry, as a new page load would.
    initialEntries: [{ pathname: "/explore", search, key: `entry-${++entries}` }],
  });
  await act(async () => root?.render(<RouterProvider router={router} />));
  await settle();
  return router;
}

function click(selector: string) {
  const target = container.querySelector(selector);
  if (!target) throw new Error(`missing ${selector}`);
  act(() => target.dispatchEvent(new window.Event("click", { bubbles: true })));
}

const publishedQueries = () =>
  requests
    .filter((request) => request.name === "fetchPublished")
    .map((request) => request.args[0] as Record<string, unknown>);

beforeEach(() => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  container = dom.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  useGalleryStore.setState({
    items: [],
    error: null,
    loading: false,
    sections: null,
    sectionsError: null,
    sectionsViewerId: null,
    liked: null,
    likedError: null,
    likedViewerId: null,
    hasMorePublished: false,
  });
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  requests.length = 0;
  queued.length = 0;
  toasts.length = 0;
  sectionsProps.length = 0;
  signedIn = true;
  publishedAnswer = async () => ({ items: [], total: 0 });
  sectionsAnswer = async () => ({ sections: [] });
  itemAnswer = async (id) => ({ item: card(id) });
});

afterAll(() => mock.restore());

describe("Made with Awesomic on Explore", () => {
  test("a model link filters the list by that model, and its chip clears the filter", async () => {
    publishedAnswer = async () => ({ items: [card("m1")], total: 1 });
    await open("?type=made&model=codex");
    expect(publishedQueries().at(-1)).toMatchObject({ model: "codex", limit: 48 });
    click("button[aria-label^='Clear model']");
    await settle();
    expect(new URLSearchParams(seen.search).has("model")).toBe(false);
    expect(publishedQueries().at(-1)?.model).toBeUndefined();
  });

  test("a remembered sort fills in once on arrival and never overrides a later history entry", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortBy, "oldest");
    const router = await open("?type=made");
    expect(new URLSearchParams(seen.search).get("sort")).toBe("oldest");
    expect(seen.action).toBe("REPLACE");
    await act(async () => router.navigate("/explore?type=made"));
    await settle();
    expect(new URLSearchParams(seen.search).has("sort")).toBe(false);
    globalThis.localStorage.removeItem(STORAGE_KEYS.trendsSortBy);
  });

  test("Back to an entry without a sort keeps it, even when the section mounts again", async () => {
    const router = await open("?type=made", <OnlyOnMade />);
    // Choosing Oldest remembers it and adds an entry.
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortBy, "oldest");
    await act(async () => router.navigate("/explore?type=made&sort=oldest"));
    await act(async () => router.navigate(-1));
    await settle();
    expect(new URLSearchParams(seen.search).has("sort")).toBe(false);
    // Leaving the section unmounts it; Back mounts it again on the entry without a sort.
    await act(async () => router.navigate("/explore?type=apps"));
    await act(async () => router.navigate(-1));
    await settle();
    expect(seen.action).toBe("POP");
    expect(seen.search).toBe("?type=made");
    globalThis.localStorage.removeItem(STORAGE_KEYS.trendsSortBy);
  });

  test("an entry first shown while the section stayed mounted keeps its view after a remount", async () => {
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortBy, "oldest");
    const router = await open("?type=made&sort=oldest", <OnlyOnMade />);
    // Newest is the default, so picking it leaves no sort in the address; then Oldest again.
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortBy, "newest");
    await act(async () => router.navigate("/explore?type=made"));
    globalThis.localStorage.setItem(STORAGE_KEYS.trendsSortBy, "oldest");
    await act(async () => router.navigate("/explore?type=made&sort=oldest"));
    await act(async () => router.navigate(-1));
    await act(async () => router.navigate("/explore?type=apps"));
    await act(async () => router.navigate(-1));
    await settle();
    expect(seen.search).toBe("?type=made");
    globalThis.localStorage.removeItem(STORAGE_KEYS.trendsSortBy);
  });

  test("picking a category adds a history entry, so Back returns to the previous view", async () => {
    sectionsAnswer = async () => ({ sections: [{ slug: "apps", label: "Apps", total: 1, items: [card("a")] }] });
    await open("?type=made");
    click("[data-chip='apps']");
    await settle();
    expect(new URLSearchParams(seen.search).get("category")).toBe("apps");
    expect(seen.action).toBe("PUSH");
    expect(publishedQueries().at(-1)).toMatchObject({ category: "apps" });
  });

  test("a signed-out Liked link asks the visitor to sign in instead of loading forever", async () => {
    signedIn = false;
    await open("?type=made&liked=1");
    expect(container.textContent).toContain("Sign in to see your liked trends");
    expect(container.querySelector("[data-skeleton]")).toBeNull();
    expect(requests.some((request) => request.name === "fetchLikedTrends")).toBe(false);
  });

  test("the curated view hands the blocks their load error and a retry that loads them again", async () => {
    sectionsAnswer = async () => {
      throw new Error("boom");
    };
    await open("?type=made&sort=curated");
    const latest = sectionsProps.at(-1);
    expect(latest?.error).not.toBeNull();
    const loadsBefore = requests.filter((request) => request.name === "fetchTrendSections").length;
    await act(async () => latest?.onRetry());
    expect(requests.filter((request) => request.name === "fetchTrendSections").length).toBe(loadsBefore + 1);
  });

  test("a failed list load says so with Retry instead of showing the previous query's cards", async () => {
    useGalleryStore.setState({ items: [card("old") as never] });
    publishedAnswer = async () => {
      throw new Error("boom");
    };
    await open("?type=made&category=apps");
    expect(container.textContent).toContain("Trends didn't load");
    expect(container.querySelector("[data-card]")).toBeNull();
    const before = publishedQueries().length;
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    await act(async () => retry?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(publishedQueries().length).toBe(before + 1);
  });
});

describe("Remix resumed after sign-up", () => {
  test("?copy= queues the trend in the composer and drops the parameter", async () => {
    await open("?type=made&copy=t1", <CopyProbe />);
    expect(queued.map((attachment) => attachment.ref)).toEqual(["t1"]);
    expect(new URLSearchParams(seen.search).has("copy")).toBe(false);
    expect(new URLSearchParams(seen.search).get("type")).toBe("made");
  });

  test("waits for the session check: nothing is queued or dropped while the account is still unknown", async () => {
    // A social sign-in returns here before /auth/me answers; adopting the account resets the composer's
    // attachments, so a chip queued in that window would be lost with the link already spent.
    await open("?type=made&copy=t1", <CopyProbe sessionSettled={false} />);
    expect(queued).toEqual([]);
    expect(requests.some((request) => request.name === "fetchGalleryItem")).toBe(false);
    expect(new URLSearchParams(seen.search).get("copy")).toBe("t1");

    await act(async () =>
      root?.render(
        <RouterProvider
          router={createMemoryRouter(
            [
              {
                path: "/explore",
                element: (
                  <Probe>
                    <CopyProbe sessionSettled />
                  </Probe>
                ),
              },
            ],
            {
              initialEntries: [{ pathname: "/explore", search: "?type=made&copy=t1", key: "settled" }],
            },
          )}
        />,
      ),
    );
    await settle();
    expect(queued.map((attachment) => attachment.ref)).toEqual(["t1"]);
    expect(new URLSearchParams(seen.search).has("copy")).toBe(false);
  });

  test("a trend that can no longer be loaded says so and still drops the parameter", async () => {
    itemAnswer = async () => {
      throw new Error("gone");
    };
    await open("?type=made&copy=t2", <CopyProbe />);
    expect(queued).toEqual([]);
    expect(toasts).toEqual(["This project can't be remixed anymore"]);
    expect(new URLSearchParams(seen.search).has("copy")).toBe(false);
  });
});
