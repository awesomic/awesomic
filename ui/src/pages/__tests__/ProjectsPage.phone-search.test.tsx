import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { Project } from "../../api/projects";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useAuthStore } = await import("../../stores/auth-store");
const { useBillingStore } = await import("../../stores/billing-store");
const { useDashboardSearchStore } = await import("../../stores/dashboard-search-store");
const { useProjectStore } = await import("../../stores/project-store");
const { useTaskStore } = await import("../../stores/task-store");
const { SidebarProvider } = await import("../../components/ui");
const { ProjectsPage } = await import("../ProjectsPage");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
globalThis.fetch = mock(
  async () => new Response(JSON.stringify({ mode: "public" }), { headers: { "Content-Type": "application/json" } }),
) as unknown as typeof fetch;

let root: Root | null = null;
let currentWindow: Window & typeof globalThis;

function makeProject(overrides: Partial<Project>): Project {
  return {
    id: "project-1",
    teamId: "t1",
    name: "Test project",
    slug: "test-project",
    description: null,
    visibility: "private",
    defaultAccess: "edit",
    kind: "standard",
    status: "active",
    coverImagePath: null,
    workspaceModelEnabled: false,
    createdBy: null,
    createdByName: null,
    createdAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    updatedAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    archivedAt: null,
    currentUserRole: "owner",
    currentUserCanEdit: true,
    isFavorite: false,
    collaborators: [],
    ...overrides,
  };
}

async function renderPhonePage(): Promise<HTMLElement> {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  // Every media query answers yes, so the page sees a phone.
  window.matchMedia = (() => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  currentWindow = window as unknown as Window & typeof globalThis;
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLFormElement: window.HTMLFormElement,
    Element: window.Element,
    Node: window.Node,
    navigator: window.navigator,
  });
  useAuthStore.setState({
    user: { id: "u1", email: "a@example.test", name: "A", role: "user", teamId: "t1", teamRole: "member" } as never,
    token: "token",
    isLoading: false,
  });
  useBillingStore.setState({ isLoading: false });
  useProjectStore.setState({
    projects: [
      makeProject({ id: "p1", name: "Coachella guide deck" }),
      makeProject({ id: "p2", name: "Brewmont checkout" }),
    ],
    isLoading: false,
    error: null,
    fetchProjects: async () => {},
  });
  useTaskStore.setState({ tasks: [], fetchTasks: async () => {} });
  useDashboardSearchStore.getState().clearQuery();
  const container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/projects"]}>
        <SidebarProvider>
          <ProjectsPage />
        </SidebarProvider>
      </MemoryRouter>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  // linkedom has no `oninput`, so React watches the focused field through its legacy `attachEvent`
  // polyfill and reads the change on keyup (same recipe as CreateSkillDialog.test).
  // linkedom reports no default `type`, and React only tracks text-like inputs.
  Object.assign(input, { attachEvent() {}, detachEvent() {} });
  if (!input.getAttribute("type")) input.setAttribute("type", "text");
  await act(async () => {
    input.dispatchEvent(new currentWindow.Event("focusin", { bubbles: true }));
    let proto = Object.getPrototypeOf(input) as object | null;
    while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
    if (proto) Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(input, value);
    input.dispatchEvent(new currentWindow.Event("input", { bubbles: true }));
    input.dispatchEvent(new currentWindow.Event("keyup", { bubbles: true }));
  });
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  useDashboardSearchStore.getState().clearQuery();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("ProjectsPage phone header", () => {
  test("puts the title first, with a search field under it and no sidebar button", async () => {
    const container = await renderPhonePage();
    expect(container.querySelector("header h1")?.textContent).toBe("Projects");
    expect(container.querySelector('header input[aria-label="Search projects"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Toggle Sidebar");
  });

  test("typing narrows the projects, and a miss says so", async () => {
    const container = await renderPhonePage();
    const input = container.querySelector('input[aria-label="Search projects"]') as HTMLInputElement;
    expect(container.textContent).toContain("Coachella guide deck");
    expect(container.textContent).toContain("Brewmont checkout");

    await typeInto(input, "coach");
    expect(container.textContent).toContain("Coachella guide deck");
    expect(container.textContent).not.toContain("Brewmont checkout");

    await typeInto(input, "zzz");
    expect(container.textContent).toContain('No projects match "zzz"');
  });

  test("keeps the sidebar's own search untouched while typing", async () => {
    const container = await renderPhonePage();
    const input = container.querySelector('input[aria-label="Search projects"]') as HTMLInputElement;
    await typeInto(input, "coach");
    expect(useDashboardSearchStore.getState().query).toBe("");
    expect(useDashboardSearchStore.getState().submittedQuery).toBe("");
  });

  test("a search submitted from the sidebar lands in the field", async () => {
    const container = await renderPhonePage();
    await act(async () => {
      useDashboardSearchStore.getState().setQuery("brew");
      useDashboardSearchStore.getState().submitQuery();
    });
    const input = container.querySelector('input[aria-label="Search projects"]') as HTMLInputElement;
    expect(input.value).toBe("brew");
    expect(container.textContent).toContain("Brewmont checkout");
    expect(container.textContent).not.toContain("Coachella guide deck");
  });
});
