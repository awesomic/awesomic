import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { HomeTask } from "@/api/home";
import { TooltipProvider } from "@/components/ui";
import { HomeColumn } from "../home-column";

type DragTarget = Parameters<typeof HomeColumn>[0]["dragTarget"];

function render(filtered: boolean, dragTarget: DragTarget = null, items: HomeTask[] = []): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <TooltipProvider>
        <HomeColumn
          column="on_hold"
          items={items}
          total={0}
          loading={false}
          loadingMore={false}
          loadMoreError={false}
          hasMore={false}
          filtered={filtered}
          dropZoneIndex={0}
          dragTarget={dragTarget}
          moveOptions={{}}
          talentHolds={{}}
          pendingTaskId={null}
          returningTaskId={null}
          onMove={() => undefined}
          dragSurfaceFor={() => null}
          onLoadMore={() => undefined}
          onOpen={() => undefined}
          onToggleRead={() => undefined}
          onOpenPreviousWorkspace={() => undefined}
          onRefresh={() => undefined}
        />
      </TooltipProvider>
    </MemoryRouter>,
  );
}

describe("HomeColumn", () => {
  test("an empty column says nothing is there, or that the filters hid it", () => {
    expect(render(false)).toContain("Nothing is on hold");
    expect(render(true)).toContain("No tasks here match these filters");
    expect(render(true)).not.toContain("Nothing is on hold");
  });

  test("the header shows the column's label", () => {
    expect(render(false)).toContain(">On hold</h2>");
  });

  const allowed = { allowed: true as const, reasonCode: null };
  const fromActive = { option: allowed, over: true, taskId: "t1", fromColumn: "active" as const, height: 80 };

  test("a card dragged over a column it can land in shows the landing slot, instead of the empty copy", () => {
    const html = render(false, fromActive);
    expect(html).toContain("data-home-landing-slot");
    expect(html).toContain("height:80px");
    expect(html).not.toContain("Nothing is on hold");
  });

  test("the slot sits above the cards already in the column", () => {
    const card = {
      id: "c1",
      title: "Other",
      projectId: null,
      projectName: null,
      source: "agent",
      column: "on_hold",
      sourceStatus: "Draft",
      attentionReason: null,
      needsYou: false,
      lastActivityAt: "2026-10-01T00:00:00.000Z",
      excerpt: "",
      unread: false,
      participants: [],
      children: [],
    } as unknown as HomeTask;
    const html = render(false, fromActive, [card]);
    expect(html.indexOf("data-home-landing-slot")).toBeLessThan(html.indexOf("task-card-c1"));
  });

  test("no slot over its own column, when the pointer is elsewhere, or when the column refuses it", () => {
    expect(render(false, { ...fromActive, fromColumn: "on_hold" })).not.toContain("data-home-landing-slot");
    expect(render(false, { ...fromActive, over: false })).not.toContain("data-home-landing-slot");
    const refused = { allowed: false as const, reasonCode: "no_slot", reason: "No free slot." };
    const html = render(false, { ...fromActive, option: refused });
    expect(html).not.toContain("data-home-landing-slot");
    expect(html).toContain("No free slot.");
  });
});
