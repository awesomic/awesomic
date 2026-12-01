import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { HomeResponse, HomeTask } from "@/api/home";
import { TooltipProvider } from "@/components/ui";
import { talentResumeHoldBanner } from "@/lib/billing/task-billing-hold";
import { HOME_LIST_SCROLL, HomeListView, HomeViewToggle } from "../home-list-view";

function task(overrides: Partial<HomeTask>): HomeTask {
  return {
    id: "task-1",
    title: "Task",
    projectId: "project-1",
    projectName: "Brand refresh",
    source: "agent",
    column: "active",
    sourceStatus: "Running",
    attentionReason: null,
    needsYou: false,
    lastActivityAt: "2026-09-09T12:00:00.000Z",
    excerpt: "",
    unread: false,
    participants: [{ kind: "agent", id: "claude", name: "Claude agent", avatarUrl: null, state: "running" }],
    children: [],
    hold: null,
    ...overrides,
  };
}

type Columns = HomeResponse["columns"];
const page = (items: HomeTask[], nextCursor: string | null = null) => ({ items, total: items.length, nextCursor });
const idle = { on_hold: false, active: false, done: false };

function render(columns: Partial<Columns>, overrides: Partial<Parameters<typeof HomeListView>[0]> = {}): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <TooltipProvider>
        <HomeListView
          columns={{ onHold: page([]), active: page([]), done: page([]), ...columns }}
          totals={{ on_hold: 0, active: 0, done: 0 }}
          loading={false}
          filtered={false}
          loadingMore={idle}
          loadMoreError={idle}
          moveFor={() => null}
          talentHolds={{}}
          onLoadMore={() => undefined}
          onOpen={() => undefined}
          onToggleRead={() => undefined}
          onOpenPreviousWorkspace={() => undefined}
          onRefresh={() => undefined}
          {...overrides}
        />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

/** The ids one row's link references, in order. */
function describedBy(html: string, taskId: string): string[] {
  const row = html.slice(html.indexOf(`data-testid="task-row-${taskId}"`));
  return /aria-describedby="([^"]*)"/.exec(row)?.[1].split(/\s+/).filter(Boolean) ?? [];
}

describe("HomeListView", () => {
  test("offers Load more on a group with another page, and Retry when that page failed", () => {
    const more = render({ active: page([task({})], "cursor-2") });
    expect(more).toContain("Load more");

    const failed = render({ active: page([task({})], "cursor-2") }, { loadMoreError: { ...idle, active: true } });
    expect(failed).toContain("Couldn&#x27;t load more · Retry");
    expect(failed).not.toContain("Load more");

    expect(render({ active: page([task({})]) })).not.toContain("Load more");
  });

  test("rows carry the ids HomePage restores focus to, and the list its remembered scroller", () => {
    const html = render({ active: page([task({ id: "t1" })]) });
    expect(html).toContain('data-task-id="t1"');
    expect(html).toContain("data-task-link");
    expect(html).toContain(`data-column-scroll="${HOME_LIST_SCROLL}"`);
  });

  test("a focused row shows a ring of its own, not only the hover tint", () => {
    const html = render({ active: page([task({ id: "t1" })]) });
    const row = html.slice(html.indexOf('data-testid="task-row-t1"'));
    const className = /class="([^"]*)"/.exec(row)?.[1] ?? "";
    expect(className).toContain("has-[:focus-visible]:ring-2");
    expect(className).toContain("has-[:focus-visible]:ring-ring");
  });

  test("describes a row by who, when and its state, and every described id exists", () => {
    const html = render({ active: page([task({ id: "t1", unread: true })]) });
    expect(describedBy(html, "t1")).toEqual(["t1-row-assignee", "t1-row-time", "t1-row-state"]);
    for (const id of describedBy(html, "t1")) expect(html).toContain(`id="${id}"`);
    // The unread dot is only paint; the assignee chip names it for screen readers.
    expect(html).toContain('class="sr-only">Unread<');
  });

  test("a row whose status only repeats its group describes no state it does not render", () => {
    const html = render({ done: page([task({ id: "d1", column: "done", sourceStatus: "Completed" })]) });
    expect(describedBy(html, "d1")).toEqual(["d1-row-assignee", "d1-row-time"]);
    expect(html).not.toContain('id="d1-row-state"');
  });

  test("an On hold Talent row shows its plan hold and the action that clears it, outside the link", () => {
    const id = "3f2c1a9e-5b7d-4c8e-9f10-2a3b4c5d6e7f";
    const talentHold = talentResumeHoldBanner({
      taskId: id,
      topUpUrl: null,
      freeMember: false,
      isOwner: true,
      planPerMember: true,
      native: false,
      refusal: "no_slot",
      hasTalentPlan: false,
    });
    const html = render(
      { onHold: page([task({ id, source: "human", column: "on_hold", sourceStatus: "On hold", needsYou: true })]) },
      { talentHolds: talentHold ? { [id]: talentHold } : {} },
    );
    expect(html).toContain("Plan needed");
    // The hold is what the user owes, so it stands in for Needs you.
    expect(html).not.toContain('data-testid="home-task-needs-you"');
    expect(html.indexOf("Choose a plan")).toBeGreaterThan(html.indexOf("</a>"));
  });
});

describe("HomeViewToggle", () => {
  test("is one single-choice group, not tabs without panels", () => {
    const html = renderToStaticMarkup(<HomeViewToggle view="list" onChange={() => undefined} />);
    expect(html).toContain('aria-label="View"');
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain("aria-controls");
    expect(html).toContain('aria-label="Board"');
    expect(html).toContain('aria-label="List"');
  });
});
