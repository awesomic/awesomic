import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { Schedule, ScheduleExecution } from "@/api/scheduled-runs";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

type Props = { children?: ReactNode; [key: string]: unknown };

// Plain stand-ins for the Radix primitives: every menu item is rendered as a button
// that fires the item's `onSelect`, and the confirm dialog shows its confirm button
// while open. What is under test is this feature's wiring, not Radix.
mock.module("@/components/ui", () => ({
  Badge: ({ children }: Props) => <span>{children}</span>,
  Button: ({ asChild, children, variant: _variant, size: _size, className: _className, ...props }: Props) =>
    asChild ? (
      children
    ) : (
      <button type="button" {...props}>
        {children}
      </button>
    ),
  ConfirmDialog: ({ open, title, confirmLabel, onConfirm }: Props) =>
    open ? (
      <div role="alertdialog" aria-label={title as string}>
        <button type="button" onClick={onConfirm as () => void}>
          {confirmLabel as string}
        </button>
      </div>
    ) : null,
  DropdownMenu: ({ children }: Props) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: Props) => children,
  DropdownMenuContent: ({ children }: Props) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ asChild, children, onSelect }: Props) =>
    asChild ? (
      children
    ) : (
      <button type="button" role="menuitem" onClick={() => (onSelect as (() => void) | undefined)?.()}>
        {children}
      </button>
    ),
  DropdownMenuSeparator: () => <hr />,
  ScopedIcon: () => null,
  Table: ({ children }: Props) => <table>{children}</table>,
  TableHeader: ({ children }: Props) => <thead>{children}</thead>,
  TableBody: ({ children }: Props) => <tbody>{children}</tbody>,
  TableRow: ({ children }: Props) => <tr>{children}</tr>,
  TableHead: ({ children }: Props) => <th>{children}</th>,
  TableCell: ({ children, colSpan }: Props) => <td colSpan={colSpan as number | undefined}>{children}</td>,
}));

const { ExecutionsTable } = await import("../ExecutionsTable");
const { ScheduleCard } = await import("../ScheduleRow");

const schedule: Schedule = {
  id: "schedule-1",
  teamId: "team",
  projectId: null,
  createdBy: null,
  title: "Nightly digest",
  prompt: "Summarize the day",
  provider: "claude",
  model: "claude-opus-5-5",
  reasoningEffort: "high",
  recurrence: { kind: "daily", hour: 9, minute: 0 },
  timezone: "UTC",
  nextRunAt: null,
  lastRunAt: null,
  status: "active",
  taskId: null,
  maxRuns: null,
  runCount: 3,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
};

const execution: ScheduleExecution = {
  id: "run-1",
  scheduledRunId: schedule.id,
  scheduledFor: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  taskId: "task-1",
  messageId: null,
  agentSessionId: null,
  runId: null,
  status: "failed",
  startedAt: null,
  finishedAt: null,
  error: "Provider timed out",
  model: "claude-opus-5-5",
  reasoningEffort: "high",
  costUsd: 0.04,
  inputTokens: 6,
  outputTokens: 88,
  createdAt: "2026-11-18T00:00:00.000Z",
};

let root: Root | null = null;
let container: HTMLElement | null = null;

function render(node: ReactNode): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(<MemoryRouter>{node}</MemoryRouter>));
  return container;
}

function buttonsNamed(host: HTMLElement, name: string): HTMLElement[] {
  return [...host.querySelectorAll("button")].filter(
    (button) => button.getAttribute("aria-label") === name || button.textContent?.trim() === name,
  ) as HTMLElement[];
}

function click(element: HTMLElement | undefined): void {
  if (!element) throw new Error("element to click is missing");
  act(() => element.click());
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("Recent runs actions", () => {
  test("names each run's controls after its schedule", () => {
    const host = render(
      <ExecutionsTable
        executions={[execution]}
        schedulesById={new Map([[schedule.id, schedule]])}
        projectNamesById={new Map()}
        nextPendingFire={null}
      />,
    );
    expect(host.querySelector('a[aria-label="Open chat for Nightly digest"]')?.getAttribute("href")).toBe(
      "/tasks/task-1",
    );
    expect(buttonsNamed(host, "View log for Nightly digest")).toHaveLength(1);
    expect(buttonsNamed(host, "Nightly digest run actions")).toHaveLength(1);
    expect(host.textContent).toContain("2h ago");
  });

  test("the log chevron opens the run's log and closes it again", () => {
    const host = render(
      <ExecutionsTable
        executions={[execution]}
        schedulesById={new Map([[schedule.id, schedule]])}
        projectNamesById={new Map()}
        nextPendingFire={null}
      />,
    );
    expect(host.querySelectorAll("pre")).toHaveLength(0);

    click(buttonsNamed(host, "View log for Nightly digest")[0]);
    const hide = buttonsNamed(host, "Hide log for Nightly digest")[0];
    expect(hide?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("pre")?.textContent).toContain("Provider timed out");

    click(hide);
    expect(host.querySelectorAll("pre")).toHaveLength(0);
    expect(buttonsNamed(host, "View log for Nightly digest")[0]?.getAttribute("aria-expanded")).toBe("false");
  });

  test("the phone menu's View log opens the same log", () => {
    const host = render(
      <ExecutionsTable
        executions={[execution]}
        schedulesById={new Map([[schedule.id, schedule]])}
        projectNamesById={new Map()}
        nextPendingFire={null}
      />,
    );
    click(buttonsNamed(host, "View log")[0]);
    expect(host.querySelector("pre")?.textContent).toContain("Provider timed out");
    expect(buttonsNamed(host, "Hide log")).toHaveLength(1);
  });

  test("a run older than a week shows its date once", () => {
    const old = { ...execution, scheduledFor: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString() };
    const host = render(
      <ExecutionsTable
        executions={[old]}
        schedulesById={new Map([[schedule.id, schedule]])}
        projectNamesById={new Map()}
        nextPendingFire={null}
      />,
    );
    // Once on the phone card and once in the desktop row; no relative label repeating it.
    const day = new Date(old.scheduledFor).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    expect(host.textContent?.split(day)).toHaveLength(3);
    expect(host.textContent).not.toMatch(/\d+[mhd] ago/);
  });
});

describe("Recent runs log row", () => {
  // A colSpan wider than the rendered columns adds a phantom column to the fixed-layout
  // table, which halves the Schedule column below `xl`, where Model is hidden.
  for (const [wide, span] of [
    [true, "6"],
    [false, "5"],
  ] as const) {
    test(`spans the ${span} rendered columns ${wide ? "with" : "without"} the Model column`, () => {
      const original = (window as { matchMedia?: unknown }).matchMedia;
      Object.assign(window, {
        matchMedia: (media: string) => ({ matches: wide, media, addEventListener() {}, removeEventListener() {} }),
      });
      try {
        const host = render(
          <ExecutionsTable
            executions={[execution]}
            schedulesById={new Map([[schedule.id, schedule]])}
            projectNamesById={new Map()}
            nextPendingFire={null}
          />,
        );
        click(buttonsNamed(host, "View log for Nightly digest")[0]);
        const logCell = [...host.querySelectorAll("pre")].map((pre) => pre.closest("td")).find(Boolean);
        // Matched on the markup: linkedom keeps React's `colSpan` attribute name as written.
        expect(logCell?.outerHTML).toMatch(new RegExp(`^<td colspan="${span}"`, "i"));
      } finally {
        Object.assign(window, { matchMedia: original });
      }
    });
  }
});

describe("Schedule card menu", () => {
  function renderCard(overrides: Partial<Schedule> = {}) {
    const calls: string[] = [];
    const host = render(
      <ScheduleCard
        schedule={{ ...schedule, ...overrides }}
        projectName={null}
        busy={false}
        onPause={(id) => calls.push(`pause:${id}`)}
        onResume={(id) => calls.push(`resume:${id}`)}
        onRunNow={(id) => calls.push(`run:${id}`)}
        onDelete={(id) => calls.push(`delete:${id}`)}
      />,
    );
    return { host, calls };
  }

  test("an active schedule offers Pause and Run now", () => {
    const { host, calls } = renderCard();
    expect(buttonsNamed(host, "Resume")).toHaveLength(0);
    click(buttonsNamed(host, "Pause")[0]);
    click(buttonsNamed(host, "Run now")[0]);
    expect(calls).toEqual(["pause:schedule-1", "run:schedule-1"]);
  });

  test("a paused schedule offers Resume instead of Pause", () => {
    const { host, calls } = renderCard({ status: "paused" });
    expect(buttonsNamed(host, "Pause")).toHaveLength(0);
    click(buttonsNamed(host, "Resume")[0]);
    expect(calls).toEqual(["resume:schedule-1"]);
  });

  test("Delete asks for confirmation before deleting", () => {
    const { host, calls } = renderCard();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();

    click(buttonsNamed(host, "Delete").find((button) => button.getAttribute("role") === "menuitem"));
    expect(calls).toEqual([]);
    const dialog = host.querySelector('[role="alertdialog"]') as HTMLElement | null;
    expect(dialog?.getAttribute("aria-label")).toBe("Delete scheduled run?");

    click(dialog?.querySelector("button") as HTMLElement | undefined);
    expect(calls).toEqual(["delete:schedule-1"]);
  });
});
