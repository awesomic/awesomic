import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { BillingStatus } from "../../api/billing";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useAuthStore } = await import("../../stores/auth-store");
const { useBillingStore } = await import("../../stores/billing-store");
const { useProjectStore } = await import("../../stores/project-store");
const { useTaskStore } = await import("../../stores/task-store");
const { SidebarProvider } = await import("../../components/ui");
const { ProjectsPage } = await import("../ProjectsPage");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
// The admission probe and anything else the page asks for: an empty, public answer.
globalThis.fetch = mock(
  async () => new Response(JSON.stringify({ mode: "public" }), { headers: { "Content-Type": "application/json" } }),
) as unknown as typeof fetch;

let root: Root | null = null;

function status(overrides: Partial<BillingStatus>): BillingStatus {
  return {
    plan: "none",
    planName: "No Plan",
    status: "none",
    usage: 0,
    limit: 0,
    creditBalance: 0,
    periodStart: null,
    periodEnd: null,
    cancelAtPeriodEnd: false,
    entitled: false,
    blockReason: "no_plan",
    ...overrides,
  };
}

async function renderPage(billing: BillingStatus): Promise<HTMLElement> {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  window.matchMedia = (() => ({
    matches: false,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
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
    user: {
      id: "u1",
      email: "free@example.test",
      name: "Free",
      role: "user",
      teamId: "t1",
      teamRole: "member",
    } as never,
    token: "token",
    isLoading: false,
  });
  useBillingStore.setState({ status: billing, isLoading: false });
  useProjectStore.setState({ projects: [], isLoading: false, error: null, fetchProjects: async () => {} });
  useTaskStore.setState({ tasks: [], fetchTasks: async () => {} });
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

function newProjectButtons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll("button")].filter(
    (button) => button.textContent?.trim() === "New project",
  ) as HTMLButtonElement[];
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("ProjectsPage New project", () => {
  // Desktop header, phone header row (a phone held sideways) and the floating phone button.

  test("stays enabled for a paid member", async () => {
    const buttons = newProjectButtons(await renderPage(status({ plan: "pro", entitled: true, blockReason: null })));
    expect(buttons.length).toBe(3);
    for (const button of buttons) expect(button.disabled).toBe(false);
  });
});
