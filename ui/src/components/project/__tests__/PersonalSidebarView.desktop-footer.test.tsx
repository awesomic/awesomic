import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { NavSectionId } from "../../nav/section-for-path";
import { SidebarProvider } from "../../ui";
import { PersonalSidebarView } from "../personal-sidebar-view";

// Renders the view directly with props only: no store is read or stubbed, so
// other files' `mock.module` stores and sidebar mocks cannot leak into it.
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    navigator: window.navigator,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
  });
  window.matchMedia = (() => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  const element = window.document.getElementById("root");
  if (!element) throw new Error("missing root");
  return element as unknown as HTMLElement;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

const noop = () => {};

type DashboardTab = "recents" | "projects" | "other";

async function renderDesktopSidebar(
  activeTab: DashboardTab,
  newTask: { onNewTask?: () => void } = {},
  impersonation: { impersonatorEmail: string | null } | null = null,
  navSection?: NavSectionId,
): Promise<void> {
  root = createRoot(installDom());
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <SidebarProvider>
          <PersonalSidebarView
            user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
            query=""
            setQuery={noop}
            clearQuery={noop}
            isImpersonating={impersonation !== null}
            impersonatorEmail={impersonation?.impersonatorEmail ?? null}
            impersonationError={null}
            stopImpersonating={async () => {}}
            navSection={navSection}
            projectsRail={null}
            recentsRail={null}
            recentsActive={activeTab === "recents"}
            projectsActive={activeTab === "projects"}
            newTaskActive={false}
            skillsActive={false}
            toolsActive={false}
            feedbackActive={false}
            scheduledActive={false}
            trendsActive={false}
            adminActive={false}
            isAdmin={false}
            showBillingStatus={false}
            homeActive={false}
            onOpenHome={noop}
            onNewTask={newTask.onNewTask ?? noop}
            onOpenRecents={noop}
            onOpenSkills={noop}
            onOpenScheduled={noop}
            onInternalNavigation={noop}
          />
        </SidebarProvider>
      </MemoryRouter>,
    );
  });
}

function documentationGroup(): string | null {
  const link = [...document.querySelectorAll("button, a")].find((node) => node.textContent?.trim() === "Documentation");
  if (!link) return null;
  if (link.closest('[data-slot="sidebar-footer"]')) return "footer";
  return "other";
}

// Without a panel, Documentation and the other secondary links stay in the footer on every route,
// Recents and Projects included.
for (const activeTab of ["recents", "projects", "other"] as const) {
  test(`keeps desktop secondary links in the footer when the active tab is ${activeTab}`, async () => {
    await renderDesktopSidebar(activeTab);
    expect(documentationGroup()).toBe("footer");
  });
}

function newTaskButton(): HTMLElement {
  const item = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === "New task");
  if (!item) throw new Error("missing New task");
  return item as HTMLElement;
}

// Without a plan a new task is still saved (it waits On hold for one), so New task is never closed.
test("New task is always enabled, and a click opens a new task", async () => {
  const onNewTask = mock(() => {});
  await renderDesktopSidebar("other", { onNewTask });
  const button = newTaskButton();
  expect(button.hasAttribute("aria-disabled")).toBe(false);
  await act(async () => button.click());
  expect(onNewTask).toHaveBeenCalledTimes(1);
});

// A second tab learns the impersonation from the server, not from the tab that
// started it, so the banner and its exit must not depend on anything else.
test("shows the impersonation banner with the acting admin and the exit", async () => {
  await renderDesktopSidebar("other", {}, { impersonatorEmail: "admin@example.test" });
  const text = document.body.textContent ?? "";
  expect(text).toContain("Impersonating");
  expect(text).toContain("From admin@example.test");
  expect([...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Return to admin")).toBe(true);
});

test("shows no impersonation banner for a normal session", async () => {
  await renderDesktopSidebar("other");
  expect(document.body.textContent ?? "").not.toContain("Impersonating");
});

// With the two-level navigation the sidebar is only the panel: Help, Explore, Admin, Download and the
// account moved to the icon rail, and the panel names its section.
test("as a panel it titles the section and leaves the secondary links to the rail", async () => {
  await renderDesktopSidebar("other", {}, null, "tasks");
  expect(documentationGroup()).toBeNull();
  expect(document.querySelector("[data-nav-panel-title]")?.textContent).toBe("Tasks");
  const labels = [...document.querySelectorAll("button, a")].map((node) => node.textContent?.trim());
  expect(labels).toContain("Scheduled");
  expect(labels).toContain("My tasks");
  expect(labels).not.toContain("Explore");
  expect(labels).not.toContain("Download");
});

test("as the Messages panel it does not offer the task items", async () => {
  await renderDesktopSidebar("other", {}, null, "messages");
  expect(document.querySelector("[data-nav-panel-title]")?.textContent).toBe("Chats");
  const labels = [...document.querySelectorAll("button, a")].map((node) => node.textContent?.trim());
  expect(labels).not.toContain("My tasks");
});
