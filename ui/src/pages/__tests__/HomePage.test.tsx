import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import {
  act,
  Children,
  cloneElement,
  createContext,
  isValidElement,
  type ReactNode,
  useContext,
  useState,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import * as mira from "@/components/ui";

type Task = {
  id: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  source: "agent" | "human";
  column: "on_hold" | "active" | "done";
  needsYou: boolean;
  sourceStatus: string;
  attentionReason: string | null;
  lastActivityAt: string;
  excerpt: string;
  unread: boolean;
  participants: Array<{ kind: "agent" | "talent"; id: string; name: string; avatarUrl: string | null; state: string }>;
  children: Array<{ id: string; name: string; state: string }>;
};

const columns = ["on_hold", "active", "done"] as const;
const keyFor = (column: (typeof columns)[number]) => (column === "on_hold" ? "onHold" : column);
const task = (overrides: Partial<Task>): Task => ({
  id: "agent-needs",
  title: "Trends page copy",
  projectId: "spring",
  projectName: "Spring campaign",
  source: "agent",
  column: "active",
  needsYou: true,
  sourceStatus: "Waiting for you",
  attentionReason: "Answer the agent's question",
  lastActivityAt: "2026-09-09T12:00:00.000Z",
  excerpt: "Claude agent: Which proof point should lead?",
  unread: true,
  participants: [{ kind: "agent", id: "claude", name: "Claude agent", avatarUrl: null, state: "waiting" }],
  children: [],
  ...overrides,
});
const response = (items: Task[]) => ({
  columns: {
    onHold: {
      items: items.filter((item) => item.column === "on_hold"),
      total: items.filter((item) => item.column === "on_hold").length,
      nextCursor: null,
    },
    active: {
      items: items.filter((item) => item.column === "active"),
      total: items.filter((item) => item.column === "active").length,
      nextCursor: null,
    },
    done: {
      items: items.filter((item) => item.column === "done"),
      total: items.filter((item) => item.column === "done").length,
      nextCursor: null,
    },
  },
});
const doneImport = {
  eligible: true,
  state: "done",
  done: 5,
  total: 5,
  teamName: "Northwind Coffee",
  projectCount: 2,
  taskCount: 5,
} as const;

let homeHandler = async () => response([]);
let statusHandler = async () =>
  doneImport as {
    state: "idle" | "importing" | "done" | "failed";
    done: number;
    total: number;
    teamName: string;
    projectCount: number;
    taskCount: number;
  };
let confirmHandler = statusHandler;
let markReadCalls: string[] = [];

mock.module("@/api/home", () => ({
  HOME_COLUMNS: columns,
  HOME_COLUMN_LABELS: { on_hold: "On hold", active: "Active", done: "Done" },
  homeColumnKey: keyFor,
  fetchHome: () => homeHandler(),
  fetchImportStatus: () => statusHandler(),
  confirmImport: () => confirmHandler(),
  markHumanTaskRead: async (taskId: string) => {
    markReadCalls.push(taskId);
  },
}));
type ArchiveOptions = { onArchiving?: (id: string) => void; onArchived?: (id: string) => void };
let archiveOptions: ArchiveOptions = {};
mock.module("@/hooks/use-archive-human-task", () => ({
  useArchiveHumanTask: (options: ArchiveOptions) => {
    archiveOptions = options;
    return { archive: () => undefined, archiving: false };
  },
}));
mock.module("@/stores/tabs-store", () => ({
  useTabsStore: (selector: (state: { openTab: () => void }) => unknown) => selector({ openTab: () => undefined }),
}));
// A click-to-open stand-in for the dropdown menus: this DOM cannot open a Radix menu.
const TestMenuOpen = createContext<{ open: boolean; toggle: () => void; close: () => void }>({
  open: false,
  toggle: () => undefined,
  close: () => undefined,
});
function TestMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <TestMenuOpen.Provider value={{ open, toggle: () => setOpen((value) => !value), close: () => setOpen(false) }}>
      {children}
    </TestMenuOpen.Provider>
  );
}
function TestMenuTrigger({ children }: { children: ReactNode }) {
  const { toggle } = useContext(TestMenuOpen);
  return isValidElement<{ onClick?: () => void }>(children) ? cloneElement(children, { onClick: toggle }) : children;
}
function TestMenuContent({ children }: { children: ReactNode }) {
  return useContext(TestMenuOpen).open ? <div role="menu">{children}</div> : null;
}
function TestMenuItem({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) {
  const { close } = useContext(TestMenuOpen);
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        onSelect?.();
        close();
      }}
    >
      {children}
    </button>
  );
}
function TestRadioGroup({ children, onValueChange }: { children: ReactNode; onValueChange?: (value: string) => void }) {
  return (
    <fieldset>
      {Children.map(children, (child) =>
        isValidElement<{ onPick?: (value: string) => void }>(child)
          ? cloneElement(child, { onPick: onValueChange })
          : child,
      )}
    </fieldset>
  );
}
function TestRadioItem({
  children,
  value,
  onPick,
}: {
  children: ReactNode;
  value: string;
  onPick?: (value: string) => void;
}) {
  const { close } = useContext(TestMenuOpen);
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={false}
      onClick={() => {
        onPick?.(value);
        close();
      }}
    >
      {children}
    </button>
  );
}
const TestMenuSection = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
mock.module("@/components/ui", () => ({
  ...mira,
  DropdownMenu: TestMenu,
  DropdownMenuTrigger: TestMenuTrigger,
  DropdownMenuContent: TestMenuContent,
  DropdownMenuGroup: TestMenuSection,
  DropdownMenuLabel: TestMenuSection,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuItem: TestMenuItem,
  DropdownMenuRadioGroup: TestRadioGroup,
  DropdownMenuRadioItem: TestRadioItem,
  ConfirmDialog: ({
    open,
    title,
    description,
    confirmLabel,
    cancelLabel,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: React.ReactNode;
    description?: React.ReactNode;
    confirmLabel?: string;
    cancelLabel?: string;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="dialog">
        <h2>{title}</h2>
        <p>{description}</p>
        <button type="button" onClick={() => onOpenChange(false)}>
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));

const { HomePage, resetHomeViewMemoryForTests } = await import("../HomePage");
const { SIDE_BY_SIDE_COLUMNS_QUERY } = await import("@/components/home/use-home-card-drag");
const { resetHomeImportSessionForTests } = await import("@/components/home/home-import");
const { HOME_TASK_SOURCE_SWITCH } = await import("@/components/home/home-task-source");

let root: Root | null = null;
let currentPath = "";

function LocationProbe() {
  currentPath = useLocation().pathname;
  return null;
}

let desktopWidth = false;
const widthListeners = new Set<() => void>();

/** Resize across the side-by-side width, telling every subscribed media query. */
function setDesktopWidth(next: boolean): void {
  desktopWidth = next;
  for (const listener of widthListeners) listener();
}

/**
 * Let the frames already queued fire. A restore is queued only once its re-render commits, and that render's
 * length is the runner's: a fixed sleep started at the click loses the race on a loaded runner.
 */
async function settleFrames(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function setupDom(): HTMLElement {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window: parsed.window,
    document: parsed.document,
    navigator: parsed.window.navigator,
    HTMLElement: parsed.window.HTMLElement,
    HTMLFormElement: parsed.window.HTMLFormElement,
    HTMLInputElement: parsed.window.HTMLInputElement,
    HTMLButtonElement: parsed.window.HTMLButtonElement,
    Element: parsed.window.Element,
    Node: parsed.window.Node,
    SVGElement: parsed.window.SVGElement,
    Event: parsed.window.Event,
    MouseEvent: parsed.window.MouseEvent,
    getComputedStyle: () => ({}),
    requestAnimationFrame: (callback: FrameRequestCallback) => parsed.window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => parsed.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  if (typeof parsed.window.matchMedia !== "function") {
    Object.defineProperty(parsed.window, "matchMedia", {
      // Phone width unless a test asks for a desktop one, where only the side-by-side query matches.
      value: (query: string) => ({
        matches: desktopWidth && query === SIDE_BY_SIDE_COLUMNS_QUERY,
        addEventListener: (_: string, listener: () => void) => widthListeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => widthListeners.delete(listener),
      }),
    });
  }
  if (typeof parsed.window.HTMLElement.prototype.scrollIntoView !== "function") {
    Object.defineProperty(parsed.window.HTMLElement.prototype, "scrollIntoView", { value: () => undefined });
  }
  const container = parsed.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

async function renderPage(): Promise<HTMLElement> {
  const container = setupDom();
  await act(async () => {
    root?.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <mira.TooltipProvider>
            <HomePage />
            <LocationProbe />
          </mira.TooltipProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  return container;
}

/** Desktop opens in Board; the List is one click on the view toggle. */
async function openList(container: HTMLElement): Promise<void> {
  await act(async () => container.querySelector<HTMLElement>('[aria-label="List"]')?.click());
}

beforeEach(() => {
  resetHomeImportSessionForTests();
  resetHomeViewMemoryForTests();
  desktopWidth = false;
  homeHandler = async () => response([]);
  statusHandler = async () => doneImport;
  confirmHandler = statusHandler;
  markReadCalls = [];
  currentPath = "";
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

afterAll(() => mock.restore());

describe("HomePage", () => {
  // The Agent / Human switch is a Talent-mode surface: an edition without Talent shows agent tasks only.
  test("offers the Agent / Human switch exactly when Talent mode is available", async () => {
    homeHandler = async () => response([task({})]);
    const container = await renderPage();
    expect(container.querySelectorAll('[aria-label="Show agent or human tasks"]').length > 0).toBe(
      HOME_TASK_SOURCE_SWITCH,
    );
    expect(container.querySelector('[aria-label="Human"]') !== null).toBe(HOME_TASK_SOURCE_SWITCH);
  });

  test("a landed archive re-reads the board, so Load more pages from the server's offsets", async () => {
    let reads = 0;
    homeHandler = async () => {
      reads += 1;
      return response([task({ id: "human-1", source: "human", column: "active" })]);
    };
    await renderPage();
    const before = reads;
    await act(async () => {
      archiveOptions.onArchiving?.("human-1");
      archiveOptions.onArchived?.("human-1");
      await Promise.resolve();
    });
    expect(reads).toBeGreaterThan(before);
  });

  test("desktop opens in Board, and a switch to List is remembered when the page comes back", async () => {
    homeHandler = async () => response([task({})]);
    desktopWidth = true;
    let container = await renderPage();
    expect(container.querySelector('[data-testid^="task-card-"]')).not.toBeNull();
    expect(container.querySelector('[data-testid^="task-row-"]')).toBeNull();
    await openList(container);
    expect(container.querySelector('[data-testid^="task-card-"]')).toBeNull();
    expect(container.querySelector('[data-testid^="task-row-"]')).not.toBeNull();

    act(() => root?.unmount());
    container = await renderPage();
    expect(container.querySelector('[data-testid^="task-card-"]')).toBeNull();
    expect(container.querySelector('[data-testid^="task-row-"]')).not.toBeNull();
  });

  test("switching Board and back to List puts the List where it was left", async () => {
    homeHandler = async () => response([task({})]);
    desktopWidth = true;
    const container = await renderPage();
    await openList(container);
    const list = container.querySelector<HTMLElement>('[data-column-scroll="list"]');
    if (!list) throw new Error("missing list scroller");
    list.scrollTop = 600;
    await act(async () => list.dispatchEvent(new Event("scroll", { bubbles: true })));

    await act(async () => container.querySelector<HTMLElement>('[aria-label="Board"]')?.click());
    await act(async () => container.querySelector<HTMLElement>('[aria-label="List"]')?.click());
    // The restore waits a frame, so the new scroller has its rows before it scrolls.
    await settleFrames();
    const remounted = container.querySelector<HTMLElement>('[data-column-scroll="list"]');
    expect(remounted).not.toBe(list);
    expect(remounted?.scrollTop).toBe(600);
  });

  test("narrowing to phone width and back puts the List where it was left", async () => {
    homeHandler = async () => response([task({})]);
    desktopWidth = true;
    const container = await renderPage();
    await openList(container);
    const list = container.querySelector<HTMLElement>('[data-column-scroll="list"]');
    if (!list) throw new Error("missing list scroller");
    list.scrollTop = 600;
    await act(async () => list.dispatchEvent(new Event("scroll", { bubbles: true })));

    await act(async () => setDesktopWidth(false));
    expect(container.querySelector('[data-column-scroll="list"]')).toBeNull();
    await act(async () => setDesktopWidth(true));
    await settleFrames();
    expect(container.querySelector<HTMLElement>('[data-column-scroll="list"]')?.scrollTop).toBe(600);
  });

  test("renders mixed tasks in the three Home columns", async () => {
    homeHandler = async () =>
      response([
        task({}),
        task({
          id: "human-working",
          title: "Logo refinement for packaging",
          source: "human",
          column: "active",
          needsYou: false,
          sourceStatus: "In progress",
          attentionReason: null,
          participants: [{ kind: "talent", id: "anna", name: "Anna K.", avatarUrl: null, state: "matched" }],
        }),
        task({
          id: "agent-done",
          title: "Onboarding email",
          column: "done",
          needsYou: false,
          sourceStatus: "Completed",
          attentionReason: null,
          unread: false,
        }),
      ]);
    const container = await renderPage();
    // The badge, not the filter chip that carries the same words.
    expect(container.querySelectorAll('[data-testid="home-task-needs-you"]')).toHaveLength(1);
    expect(container.textContent).toContain("Logo refinement for packaging");
    expect(container.textContent).toContain("Onboarding email");
  });

  test("the Needs you filter keeps only the tasks whose turn is the user's", async () => {
    homeHandler = async () =>
      response([
        task({}),
        task({
          id: "human-active-no-badge",
          title: "Logo refinement for packaging",
          source: "human",
          column: "active",
          needsYou: false,
          sourceStatus: "In progress",
          attentionReason: null,
        }),
      ]);
    const container = await renderPage();
    expect(container.textContent).toContain("Logo refinement for packaging");

    // Needs you lives in the toolbar's Filter menu.
    const filterButton = container.querySelector<HTMLButtonElement>('button[aria-label="Filter"]');
    if (!filterButton) throw new Error("missing Filter menu");
    await act(async () => {
      filterButton.click();
    });
    const needsYouItem = [...document.querySelectorAll('[role="menuitemradio"]')].find(
      (item) => item.textContent === "Needs you",
    );
    if (!needsYouItem) throw new Error("missing Needs you filter");
    await act(async () => {
      (needsYouItem as HTMLElement).click();
    });

    // Only the task carrying the badge survives the filter.
    expect(container.textContent).not.toContain("Logo refinement for packaging");
    expect(container.textContent).toContain("Trends page copy");
  });

  test("a task that needs nobody shows no badge", async () => {
    homeHandler = async () =>
      response([
        task({ id: "agent-running", title: "Quiet run", column: "active", needsYou: false, attentionReason: null }),
      ]);
    const container = await renderPage();
    expect(container.querySelectorAll('[data-testid="home-task-needs-you"]')).toHaveLength(0);
  });

  test("opening an unread Marketplace card clears its dot and leaves mark-read to the task page", async () => {
    homeHandler = async () =>
      response([
        task({
          id: "human-unread",
          title: "Logo refinement for packaging",
          source: "human",
          needsYou: false,
          sourceStatus: "In progress",
          attentionReason: null,
          participants: [{ kind: "talent", id: "anna", name: "Anna K.", avatarUrl: null, state: "matched" }],
        }),
      ]);
    const container = await renderPage();
    const card = container.querySelector('[data-testid="task-card-human-unread"]');
    const link = card?.querySelector("a");
    if (!card || !link) throw new Error("missing Marketplace card");
    expect(card.querySelector(".bg-destructive")).not.toBeNull();

    await act(async () => {
      // A plain primary click; the DOM shim has no MouseEvent, and the card only opens on button 0.
      const click = new window.Event("click", { bubbles: true, cancelable: true });
      Object.defineProperty(click, "button", { value: 0 });
      link.dispatchEvent(click);
    });

    expect(currentPath).toBe("/tasks/human-unread");
    // The card reads as read at once; the server hears about it from the task page, which marks
    // the thread read on mount (`use-human-task.test.ts`), so Home must not send a second request.
    expect(card.querySelector(".bg-destructive")).toBeNull();
    expect(markReadCalls).toEqual([]);
  });

  test("renders the account empty state", async () => {
    const container = await renderPage();
    expect(container.textContent).toContain("Nothing here yet");
    expect(container.textContent).toContain("Tasks with your talents and AI agents will show up here.");
  });

  test("renders filtered-empty copy after a search", async () => {
    homeHandler = async () => response([task({})]);
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]');
    if (!input) throw new Error("missing search input");
    await act(async () => {
      input.value = "no such task";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("No tasks found");
    expect(container.textContent).toContain("Clear filters");
  });

  test("shows the delayed-update state after a stale refresh fails", async () => {
    const realNow = Date.now;
    let now = Date.parse("2026-09-09T12:00:00.000Z");
    Date.now = () => now;
    homeHandler = async () => response([task({})]);
    const container = await renderPage();
    now += 4 * 60_000;
    homeHandler = async () => {
      throw new Error("offline");
    };
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Updates delayed · Last synced 4 min ago");
    Date.now = realNow;
  });

  // The background Marketplace import is a hosted surface (MARKETPLACE_IMPORT_ENABLED).
});
