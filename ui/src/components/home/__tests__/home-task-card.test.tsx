import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { HomeTask } from "@/api/home";
import { TooltipProvider } from "@/components/ui";
import { HomeTaskCard } from "../home-task-card";
import type { HomeTaskMove } from "../home-task-card-actions";
import {
  assigneeShortName,
  boardStatus,
  boardStatusLabel,
  providerLogo,
  taskStateBadge,
} from "../home-task-presentation";
import { handlers, task } from "./home-task-card-fixtures";

function render(card: HomeTask, move: HomeTaskMove | null = null): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <TooltipProvider>
        <ul>
          <HomeTaskCard task={card} {...handlers} move={move} />
        </ul>
      </TooltipProvider>
    </MemoryRouter>,
  );
}

/** The ids the link references. `aria-describedby` overrides its description, so content inside
 * the link but outside these ids is never announced. */
function describedBy(html: string): string[] {
  return /aria-describedby="([^"]*)"/.exec(html)?.[1].split(/\s+/).filter(Boolean) ?? [];
}

/**
 * The markup each referenced element owns, from its own id up to the next one. What lives here
 * is exactly what a screen reader gets, so a test can prove a word is reachable rather than
 * merely present in the card.
 */
function describedMarkup(html: string): string {
  return describedBy(html)
    .map((id) => {
      const at = html.indexOf(`id="${id}"`);
      if (at === -1) return "";
      const next = html.indexOf('id="', at + 1);
      return html.slice(at, next === -1 ? html.length : next);
    })
    .join(" ");
}

describe("HomeTaskCard", () => {
  test("keeps the compact card focused on task truth: no excerpt, attention line, project or child agents", () => {
    const html = render(
      task({
        title: "Pitch deck v2",
        attentionReason: "Run failed",
        excerpt: "Claude agent: working on it",
        children: [
          { id: "research", name: "Research", state: "running" },
          { id: "slides", name: "Slides", state: "completed" },
        ],
      }),
    );
    expect(html).toContain("Pitch deck v2");
    expect(html).not.toContain("Run failed");
    expect(html).not.toContain("Claude agent: working on it");
    expect(html).not.toContain("Brand refresh");
    expect(html).not.toContain("Research");
    expect(html).not.toContain("Slides");
  });

  test("names the link by its title and describes it by who, when and its state", () => {
    const html = render(task({ id: "t1", title: "Pitch deck v2" }));
    expect(html).toContain('aria-labelledby="t1-title"');
    expect(html).toContain('id="t1-title"');
    // Every described id has to exist, or the reference silently describes nothing.
    expect(describedBy(html)).toEqual(["t1-assignee", "t1-time", "t1-state"]);
    for (const id of describedBy(html)) expect(html).toContain(`id="${id}"`);
    // The assignee and the time were announced on main; naming the link by title is what
    // dropped them, so they only come back through the description.
    expect(describedMarkup(html)).toContain("Claude agent");
    expect(describedMarkup(html)).toContain("In progress");
  });

  test("a card whose status only repeats its column describes no state it does not render", () => {
    const html = render(task({ id: "d1", column: "done", sourceStatus: "Completed" }));
    expect(describedBy(html)).toEqual(["d1-assignee", "d1-time"]);
    expect(html).not.toContain('id="d1-state"');
  });

  test("keeps the card body a real link so it can be opened in a new tab", () => {
    const html = render(task({ title: "Pitch deck v2" }));
    const body = html.slice(html.indexOf('href="/tasks/task-1"'));
    expect(body).toContain("Pitch deck v2");
    expect(body.indexOf("In progress")).toBeGreaterThan(-1);
    expect(body.indexOf("In progress")).toBeLessThan(body.indexOf("</a>"));
  });

  test("names the unread state for assistive tech instead of leaving a bare dot", () => {
    const read = render(task({ unread: true }));
    // The word has to sit inside an element the link actually references: an `sr-only` span
    // nobody points at is markup, not an announcement. Dropping the assignee id from
    // aria-describedby fails here, which a substring search over the whole card never would.
    expect(describedBy(read)).toContain("task-1-assignee");
    expect(describedMarkup(read)).toContain('class="sr-only">Unread<');
    expect(render(task({ unread: false }))).not.toContain("Unread");
  });

  test("shows each agent its own provider mark and nothing when the provider is unknown", () => {
    const agent = (id: string): HomeTask => ({
      ...task({}),
      participants: [{ kind: "agent", id, name: `${id} agent`, avatarUrl: null, state: "running" }],
    });
    expect(providerLogo(agent("claude"))).toContain("provider-logos/claude-code.svg");
    expect(providerLogo(agent("codex"))).toContain("provider-logos/codex.svg");
    expect(providerLogo(agent("cursor"))).toContain("provider-logos/cursor.svg");
    expect(providerLogo(agent("opencode"))).toContain("provider-logos/opencode.svg");
    expect(providerLogo(agent("ai_agent"))).toBeNull();
    expect(providerLogo({ ...task({}), participants: [] })).toBeNull();
    expect(
      providerLogo({
        ...task({ source: "human" }),
        participants: [{ kind: "talent", id: "claude", name: "Claude K.", avatarUrl: null, state: "matched" }],
      }),
    ).toBeNull();

    const html = render(agent("cursor"));
    expect(html).toContain("provider-logos/cursor.svg");
    expect(html).not.toContain("provider-logos/claude-code.svg");
  });

  test("keeps the Needs you badge on a card whose turn is the user's, with its reason on hover", () => {
    const needed = render(task({ needsYou: true, attentionReason: "Review the result" }));
    expect(needed).toContain('data-testid="home-task-needs-you"');
    expect(needed).toContain("Needs you");
    expect(needed).toContain('title="Review the result"');
    // Touch and keyboard users read the reason too.
    expect(needed).toContain('class="sr-only">: Review the result<');
    expect(render(task({ needsYou: false }))).not.toContain("Needs you");
  });

  test("shows one state per card: Needs you replaces its status, and a status that repeats the column is dropped", () => {
    const review = { sourceStatus: "Review" } as const;
    expect(taskStateBadge(task({ ...review, needsYou: true }))).toBe("needs_you");
    const needed = render(task({ ...review, needsYou: true }));
    expect(needed).toContain("Needs you");
    expect(needed).not.toContain("On review");

    expect(taskStateBadge(task({ ...review, needsYou: false }))).toBe("status");
    expect(taskStateBadge(task({ column: "on_hold", sourceStatus: "On hold" }))).toBeNull();
    expect(taskStateBadge(task({ column: "done", sourceStatus: "Completed" }))).toBeNull();
    // A status the column does not say still shows: a failed turn kept in Done, a stopped one in Active.
    expect(taskStateBadge(task({ column: "done", sourceStatus: "Failed" }))).toBe("status");
    expect(taskStateBadge(task({ column: "active", sourceStatus: "Stopped" }))).toBe("status");

    // The more specific state wins over Needs you: a failure, a billing hold, a Talent status as written.
    expect(taskStateBadge(task({ sourceStatus: "Failed", needsYou: true }))).toBe("status");
    expect(taskStateBadge(task({ column: "on_hold", sourceStatus: "On hold", needsYou: true }), "no_plan")).toBe(
      "hold",
    );
    expect(taskStateBadge(task({ column: "on_hold", sourceStatus: "On hold", needsYou: true }), "ready")).toBe(
      "needs_you",
    );
    expect(
      taskStateBadge(task({ source: "human", participants: [], sourceStatus: "Needs your answer", needsYou: true })),
    ).toBe("status");
  });

  test("a status that stands in for Needs you keeps its reason on hover and for screen readers", () => {
    // A Talent brief whose assistant failed sends the customer to the form (#4707): the status
    // reads as written, and the reason must not disappear with the Needs you badge.
    const brief = render(
      task({
        source: "human",
        participants: [],
        sourceStatus: "Needs your answer",
        needsYou: true,
        attentionReason: "Finish your brief in the form",
      }),
    );
    expect(brief).toContain("Needs your answer");
    expect(brief).toContain('title="Finish your brief in the form"');
    expect(brief).toContain('class="sr-only">: Finish your brief in the form<');
    // A failure that needs the user keeps its reason too; a status the user owes nothing on has none.
    const failed = render(task({ sourceStatus: "Failed", needsYou: true, attentionReason: "Retry the turn" }));
    expect(failed).toContain('title="Retry the turn"');
    expect(render(task({ sourceStatus: "Failed", needsYou: false, attentionReason: "Retry the turn" }))).not.toContain(
      "Retry the turn",
    );
  });

  test("shows a talent participant without a secondary category badge", () => {
    const html = render(
      task({
        id: "human_1",
        source: "human",
        title: "Logo refinement for packaging",
        sourceStatus: "In progress",
        participants: [{ kind: "talent", id: "anna", name: "Anna K.", avatarUrl: null, state: "matched" }],
      }),
    );
    expect(html).toContain("Anna K. · Talent");
    // The chip names the talent beside a one-letter avatar.
    expect(html).toContain(">Anna K.</span>");
    expect(html).toContain(">A</span>");
    expect(html).not.toContain("Brand refresh");
  });

  test("names the assignee chip by provider or talent, never by a bare role fragment", () => {
    const agent = (name: string): HomeTask => ({
      ...task({}),
      participants: [{ kind: "agent", id: "x", name, avatarUrl: null, state: "running" }],
    });
    expect(assigneeShortName(agent("Claude agent"))).toBe("Claude");
    expect(assigneeShortName(agent("Codex agent"))).toBe("Codex");
    expect(assigneeShortName(agent("AI agent"))).toBe("AI agent");
    expect(assigneeShortName({ ...task({}), participants: [] })).toBe("AI agent");
    expect(
      assigneeShortName({
        ...task({ source: "human" }),
        participants: [{ kind: "talent", id: "anna", name: "Anna K.", avatarUrl: null, state: "matched" }],
      }),
    ).toBe("Anna K.");
    expect(assigneeShortName({ ...task({ source: "human" }), participants: [] })).toBe("No talent yet");
  });

  test("a teammate card names who assigned it to the assignee, and the assignee to everyone else", () => {
    const teammate = (state: string, name: string): HomeTask => ({
      ...task({ source: "human" }),
      participants: [{ kind: "teammate", id: "p", name, avatarUrl: null, state }],
    });
    expect(assigneeShortName(teammate("assigned_by", "Olivia Park"))).toBe("From Olivia Park");
    expect(assigneeShortName(teammate("assigned", "Daria Kim"))).toBe("Daria Kim · Teammate");
    expect(assigneeShortName(teammate("unassigned", "Unassigned"))).toBe("Unassigned");
  });

  test("a teammate card reads its status in the agent projection's labels", () => {
    const card = (sourceStatus: string): HomeTask => ({
      ...task({ source: "human", sourceStatus }),
      participants: [{ kind: "teammate", id: "p", name: "Daria", avatarUrl: null, state: "assigned" }],
    });
    expect(boardStatus(card("Running"))).toBe("In progress");
    expect(boardStatus(card("Completed"))).toBe("Done");
  });

  test("a Talent task with no participant yet says it has no talent yet, not that it is matching one", () => {
    const html = render(
      task({
        id: "human_5",
        source: "human",
        sourceStatus: "On hold",
        participants: [],
      }),
    );
    expect(html).toContain("No talent yet");
    expect(html).not.toContain("Matching a talent");
    // A plain placeholder, not the dashed mark of a matching talent.
    expect(html).not.toContain("border-dashed");
  });

  test("a Talent task waiting on a brief answer shows that label in place of Needs you, and no talent yet", () => {
    const html = render(
      task({
        id: "human_6",
        source: "human",
        column: "active",
        sourceStatus: "Needs your answer",
        needsYou: true,
        attentionReason: "Answer the brief questions",
        participants: [],
      }),
    );
    expect(html).toContain("Needs your answer");
    expect(html).toContain("No talent yet");
    // The status already says what the user owes: one state, not two.
    expect(html).not.toContain('data-testid="home-task-needs-you"');
  });

  test("uses the honest matching state for an unassigned talent task", () => {
    const html = render(
      task({
        id: "human_4",
        source: "human",
        sourceStatus: "In queue",
        participants: [{ kind: "talent", id: "matching", name: "Matching…", avatarUrl: null, state: "matching" }],
      }),
    );
    expect(html).toContain("Matching a talent");
    expect(html).toContain("border-dashed");
    expect(html).not.toContain("Matching your talent…");
  });

  test("a movable card is a drag surface where the pointer can drag, and keeps its menu", () => {
    const options = {
      on_hold: { allowed: true, reasonCode: null },
      active: { allowed: true, reasonCode: "already_there" },
      done: { allowed: true, reasonCode: null },
    } as const;
    const surface = { onPointerDown: () => undefined, onClickCapture: () => undefined };
    const draggable = render(task({}), { options, onMove: () => undefined, dragSurface: surface });
    expect(draggable).toContain("lg:cursor-grab");
    expect(draggable).toContain('aria-label="More actions for Task"');
    // Touch: no drag surface, so a finger scrolls the board; "Move to" in the menu moves it.
    const touch = render(task({}), { options, onMove: () => undefined, dragSurface: null });
    expect(touch).not.toContain("cursor-grab");
    expect(touch).toContain('aria-label="More actions for Task"');
    expect(render(task({}))).not.toContain("cursor-grab");
    // The grip is gone: the whole card is the handle now.
    expect(draggable).not.toContain('title="Drag to another column"');
  });

  test("a card that came back after a refused move fades in where it returned", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <TooltipProvider>
          <ul>
            <HomeTaskCard task={task({})} {...handlers} returning />
          </ul>
        </TooltipProvider>
      </MemoryRouter>,
    );
    expect(html).toContain("motion-safe:fade-in-0");
    expect(render(task({}))).not.toContain("motion-safe:fade-in-0");
  });
});

describe("boardStatus", () => {
  test("shows the state the projection reported instead of a confident stand-in", () => {
    expect(boardStatus(task({ sourceStatus: "Draft" }))).toBe("Draft");
    expect(boardStatus(task({ sourceStatus: "Queued" }))).toBe("In queue");
    expect(boardStatus(task({ sourceStatus: "Running" }))).toBe("In progress");
    expect(boardStatus(task({ sourceStatus: "Waiting for you" }))).toBe("On review");
    expect(boardStatus(task({ sourceStatus: "Completed" }))).toBe("Done");
    expect(boardStatus(task({ sourceStatus: "Failed" }))).toBe("Failed");
    expect(boardStatus(task({ sourceStatus: "On hold" }))).toBe("On hold");
    expect(boardStatus(task({ sourceStatus: "Stopped" }))).toBe("Stopped");
    expect(boardStatus(task({ sourceStatus: "Unknown status" }))).toBe("Unknown");
    expect(boardStatus(task({ sourceStatus: "Some future status" }))).toBe("Unknown");
  });

  test("reads a chat v1 task's own stage (no chat yet, or re-staged) instead of Unknown", () => {
    expect(boardStatus(task({ sourceStatus: "todo" }))).toBe("In queue");
    expect(boardStatus(task({ sourceStatus: "in_progress" }))).toBe("In progress");
    expect(boardStatus(task({ sourceStatus: "needs_review" }))).toBe("On review");
    expect(boardStatus(task({ sourceStatus: "blocked" }))).toBe("Blocked");
    expect(boardStatus(task({ sourceStatus: "done" }))).toBe("Done");
    expect(boardStatus(task({ source: "human", sourceStatus: "on_hold" }))).toBe("On hold");
    expect(boardStatusLabel(task({ source: "human", sourceStatus: "needs_review" }))).toBe("On review");
  });

  test("reads a talent task's own status in the same vocabulary", () => {
    expect(boardStatus(task({ source: "human", sourceStatus: "On review" }))).toBe("On review");
    expect(boardStatus(task({ source: "human", sourceStatus: "Done" }))).toBe("Done");
    expect(boardStatus(task({ source: "human", sourceStatus: "Unknown status" }))).toBe("Unknown");
  });

  test("renders the mapped label, not the raw one", () => {
    const html = render(task({ sourceStatus: "Waiting for you" }));
    expect(html).toContain("On review");
    expect(html).not.toContain("Waiting for you");
  });

  test("a talent title this build has no mapping for is shown as written, not as Unknown", () => {
    expect(boardStatusLabel(task({ source: "human", sourceStatus: "In Revision" }))).toBe("In Revision");
    expect(boardStatusLabel(task({ source: "human", sourceStatus: "Unknown status" }))).toBe("Unknown");
    expect(boardStatusLabel(task({ sourceStatus: "Some future status" }))).toBe("Unknown");
  });
});

describe("HomeTaskCard title", () => {
  test("shows a chat title's machine paths readably, in the text, its tooltip and the menu label", () => {
    const html = render(
      task({ title: "Fix /vercel/sandbox/artifacts/projects/3d72c41b-5c04-4b74-ae01-2f541cc4e24d/ui/src/a.tsx" }),
    );
    expect(html).toContain('title="Fix ./ui/src/a.tsx"');
    expect(html).toContain(">Fix ./ui/src/a.tsx</span>");
    expect(html).toContain('aria-label="More actions for Fix ./ui/src/a.tsx"');
    expect(html).not.toContain("/artifacts/projects/3d72c41b");
  });
});
