import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

let navV2Active = true;
let viewer: { id: string } | null = null;
let authLoading = false;
let locationState: unknown = null;
let searchParams = new URLSearchParams();
const setSearchParams = (update: (params: URLSearchParams) => URLSearchParams) => {
  searchParams = update(searchParams);
};

mock.module("@/components/nav/use-nav-v2-active", () => ({ useNavV2Active: () => navV2Active }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: { user: { id: string } | null; isLoading: boolean }) => unknown) =>
    select({ user: viewer, isLoading: authLoading }),
}));
mock.module("react-router-dom", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => <a href="/">{children}</a>,
  useLocation: () => ({ pathname: "/explore", search: "", state: locationState }),
  useNavigate: () => () => undefined,
  useSearchParams: () => [searchParams, setSearchParams],
}));
mock.module("../use-trend-copy-param", () => ({ useTrendCopyParam: () => undefined }));
mock.module("../ExploreFeatured", () => ({ ExploreFeatured: () => <div data-featured /> }));
mock.module("../ExploreAgents", () => ({ ExploreAgents: () => null }));
mock.module("../ExploreSkills", () => ({ ExploreSkills: () => null }));
mock.module("../ExploreApps", () => ({ ExploreApps: () => null }));
mock.module("../ExploreMadeWithAwesomic", () => ({ CATEGORY_CHIP: "", ExploreMadeWithAwesomic: () => null }));

const { ExploreCatalog } = await import("../ExploreCatalog");

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  authLoading = false;
  locationState = null;
  searchParams = new URLSearchParams();
});

afterAll(() => mock.restore());

async function renderCatalog() {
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
  await act(async () => root?.render(<ExploreCatalog />));
  return container;
}

const sectionRow = (container: Element) => container.querySelector('[aria-label="Explore sections"]');

describe("ExploreCatalog section selector", () => {
  test("a signed-in desktop leaves the sections to the app panel", async () => {
    navV2Active = true;
    viewer = { id: "viewer" };
    expect(sectionRow(await renderCatalog())).toBeNull();
  });

  test("a signed-out desktop visitor has no app panel, so the page shows the section row", async () => {
    navV2Active = true;
    viewer = null;
    const row = sectionRow(await renderCatalog());
    expect(row?.textContent).toContain("Made with Awesomic");
    expect(row?.textContent).toContain("Apps");
  });

  test("while the session check runs the row stays hidden, so a signed-in reader never sees it flash", async () => {
    navV2Active = true;
    viewer = null;
    authLoading = true;
    expect(sectionRow(await renderCatalog())).toBeNull();
  });

  test("picking a section in the row opens it and drops the previous section's category", async () => {
    navV2Active = true;
    viewer = null;
    searchParams = new URLSearchParams("type=made&category=landing-page");
    const row = sectionRow(await renderCatalog());
    const apps = [...(row?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Apps");
    if (!apps) throw new Error("missing Apps chip");
    await act(async () => (apps as unknown as HTMLElement).click());
    expect(searchParams.get("type")).toBe("apps");
    expect(searchParams.get("category")).toBeNull();
  });

  test("a phone shows the section row whether or not the visitor is signed in", async () => {
    navV2Active = false;
    viewer = { id: "viewer" };
    expect(sectionRow(await renderCatalog())).not.toBeNull();
    act(() => root?.unmount());
    root = null;
    viewer = null;
    expect(sectionRow(await renderCatalog())).not.toBeNull();
  });
});
