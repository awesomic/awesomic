import { describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

/** The side a test parks the swipe open on, and the options the row last gave the swipe. */
let swipeSide: "leading" | "trailing" | null = null;
let swipeOptions: { enabled: boolean; trailingWidth: number; onTrailingCommit: () => void } | null = null;
mock.module("../use-mobile-row-swipe", () => ({
  useMobileRowSwipe: (_ref: unknown, options: NonNullable<typeof swipeOptions>) => {
    swipeOptions = options;
    return {
      offset: 0,
      side: swipeSide,
      armed: false,
      dragging: false,
      close: () => {},
      cancelGesture: () => {},
      consumeClick: () => false,
    };
  },
}));
mock.module("../use-long-press", () => ({
  useLongPress: () => ({ consumeClick: () => false }),
}));
// Radix tooltips cannot mount in the test DOM; render the trigger alone so the row's marker is checkable.
const realUi = await import("@/components/ui");
mock.module("@/components/ui", () => ({
  ...realUi,
  Tooltip: ({ children }: { children?: unknown }) => children,
  TooltipTrigger: ({ children }: { children?: unknown }) => children,
  TooltipContent: () => null,
}));

const { MobileGenerationRow } = await import("../MobileGenerationRow");

type Props = Parameters<typeof MobileGenerationRow>[0];

async function render(props: Partial<Props>): Promise<{
  row: HTMLElement;
  /** The leading avatar column. */
  lead: HTMLElement;
  /** Title line, preview line, then the optional client badge. */
  lines: HTMLElement[];
  dispose: () => Promise<void>;
}> {
  const { document, window } = parseHTML('<html><body><ul id="root"></ul></body></html>');
  const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root") as unknown as HTMLElement;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(MobileGenerationRow, {
        title: "Pricing page",
        updatedAt: "2026-08-21T10:00:00Z",
        ...props,
      } as Props),
    );
  });
  const row = container.querySelector("li") as unknown as HTMLElement;
  const button = row.querySelector("button") as unknown as HTMLElement;
  const lead = button.firstElementChild as unknown as HTMLElement;
  const lines = Array.from(button.lastElementChild?.children ?? []) as unknown as HTMLElement[];
  return {
    row,
    lead,
    lines,
    dispose: async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, saved);
    },
  };
}

const classesOf = (element: Element): string[] => (element.getAttribute("class") ?? "").split(/\s+/);

describe("MobileGenerationRow", () => {
  test("clamps the preview to two lines instead of truncating it", async () => {
    const { lines, dispose } = await render({ lastMessage: "A long enough preview to wrap onto a second line" });
    const preview = lines[1]?.firstElementChild as Element;

    expect(preview.textContent).toBe("A long enough preview to wrap onto a second line");
    expect(classesOf(preview)).toContain("line-clamp-2");
    // `truncate` sets white-space: nowrap, which line-clamp-2 does not reset,
    // so the two classes together render one line forever.
    expect(classesOf(preview)).not.toContain("truncate");

    await dispose();
  });

  test("names a talent's client on the title line, apart from the person", async () => {
    const { lines, lead, dispose } = await render({ subtitle: "Ada Example", clientName: "Acme" });
    // A phone row has no room for the words beside a real title: the glyph names the client.
    const marker = lines[0]?.querySelector('[data-testid="client-task-label"]');
    expect(marker?.getAttribute("aria-label")).toBe("Client task · Acme");
    expect(lines[0]?.textContent).not.toContain("Client task");
    expect(lines[1]?.textContent).toBe("Ada Example");
    expect(lead.textContent).not.toContain("Client");
    await dispose();
  });

  test("carries no avatar on the preview line", async () => {
    const { row, lines, dispose } = await render({
      subtitle: "Ada Example",
      lastMessage: "Ready for review",
      participants: [
        { id: "u1", name: "Ada Example", avatarUrl: null },
        { id: "u2", name: "Grace Example", avatarUrl: null },
      ],
      avatarUrl: "/api/users/u1/avatar",
    } as Partial<Props>);

    expect(lines[1]?.querySelectorAll('img, [data-slot="avatar"], [data-slot="avatar-fallback"]').length).toBe(0);
    expect(row.querySelectorAll("img").length).toBe(0);
    expect(row.textContent).not.toContain("Ada");

    await dispose();
  });

  test("aligns the status slot with the first line of the preview", async () => {
    const { lines, dispose } = await render({ lastMessage: "Ready for review", unread: true });
    const line2 = lines[1] as HTMLElement;
    const status = line2.lastElementChild as Element;

    expect(classesOf(line2)).toContain("items-start");
    expect(classesOf(line2)).not.toContain("items-center");
    // The row keeps its one-line height here, not on the status slot, so the
    // slot can be exactly as tall as the line it marks.
    expect(classesOf(line2)).toContain("min-h-5");
    expect(classesOf(status)).toContain("h-4");
    expect(classesOf(status)).toContain("w-5");

    await dispose();
  });

  test("reserves the status slot whatever the chat is doing", async () => {
    const idle = await render({ lastMessage: "Ready for review" });
    const idleStatus = idle.lines[1]?.lastElementChild as Element;
    expect(idleStatus.getAttribute("aria-hidden")).toBe("true");
    expect(idleStatus.childElementCount).toBe(0);
    await idle.dispose();

    const unread = await render({ lastMessage: "Ready for review", unread: true });
    const unreadStatus = unread.lines[1]?.lastElementChild as Element;
    expect(unreadStatus.getAttribute("aria-label")).toBe("Unread");
    expect(unreadStatus.childElementCount).toBe(1);
    await unread.dispose();

    const working = await render({ lastMessage: "Ready for review", running: true });
    const workingStatus = working.lines[1]?.lastElementChild as Element;
    expect(workingStatus.getAttribute("aria-label")).toBe("Working");
    expect(workingStatus.childElementCount).toBe(1);
    await working.dispose();

    const named = await render({ lastMessage: "Ready for review", running: true, provider: "claude" });
    expect(named.lead.getAttribute("aria-label")).toBe("Claude is working");
    const namedStatus = named.lines[1]?.lastElementChild as Element;
    expect(namedStatus.getAttribute("aria-hidden")).toBe("true");
    expect(namedStatus.childElementCount).toBe(1);
    await named.dispose();
  });

  test("gives the leading avatar to whoever wrote last", async () => {
    const human = await render({
      lastMessage: "One more pass on the hero",
      lastMessageRole: "user",
      lastMessageAuthorName: "Ada Example",
      lastMessageAuthorAvatarUrl: "/api/users/ada/avatar?v=1",
      provider: "claude",
    });
    const slot = human.lead;
    expect(slot.getAttribute("aria-label")).toBe("Ada Example wrote last");
    // The avatar TOOK the place the provider logo would have had rather than
    // joining it, so the row still carries exactly one of them. Whether the
    // photo itself paints is a browser concern: Radix swaps the fallback for
    // an <img> only once the image loads, which never happens here.
    expect(slot.getAttribute("data-slot")).toBe("avatar");
    expect(slot.getAttribute("data-size")).toBe("lg");
    expect(slot.querySelectorAll("svg").length).toBe(0);
    expect(human.row.querySelectorAll('[data-slot="avatar"]').length).toBe(1);
    expect(human.lines[0]?.querySelectorAll('img, [data-slot="avatar"], svg').length).toBe(0);
    expect(human.lines[1]?.querySelectorAll('img, [data-slot="avatar"]').length).toBe(0);
    expect(slot.textContent).toBe("AE");
    await human.dispose();

    const anonymous = await render({ lastMessage: "hi", lastMessageRole: "user" });
    expect(anonymous.lead.getAttribute("aria-label")).toBe("A teammate wrote last");
    await anonymous.dispose();
  });

  test("keeps the provider icon when the agent replied last", async () => {
    const agent = await render({
      lastMessage: "Shipped the draft",
      lastMessageRole: "assistant",
      provider: "claude",
    });
    const slot = agent.lead;
    expect(slot.getAttribute("aria-label")).toBe("Claude chat");
    expect(slot.getAttribute("data-size")).toBe("lg");
    expect(slot.querySelectorAll("svg").length).toBe(1);
    expect(agent.row.querySelectorAll('img, [data-slot="avatar"]').length).toBe(1);
    expect(agent.lines[0]?.querySelectorAll("svg").length).toBe(0);
    await agent.dispose();

    // An agent not known yet still fills the avatar, and the spinner speaks.
    const unknown = await render({ lastMessage: "Starting", running: true, provider: null });
    expect(unknown.lead.getAttribute("aria-label")).toBe("AI agent");
    expect(unknown.lead.querySelectorAll("svg").length).toBe(1);
    expect(unknown.lines[1]?.lastElementChild?.getAttribute("aria-label")).toBe("Working");
    await unknown.dispose();

    // With an avatar in the leading slot the provider is unnamed, so the
    // spinner has to speak for itself.
    const humanThenRunning = await render({
      lastMessage: "One more pass",
      lastMessageRole: "user",
      lastMessageAuthorName: "Ada Example",
      provider: "claude",
      running: true,
    });
    expect(humanThenRunning.lines[1]?.lastElementChild?.getAttribute("aria-label")).toBe("Working");
    await humanThenRunning.dispose();
  });

  test("falls back to the subtitle, and holds the line when there is neither", async () => {
    const withSubtitle = await render({ subtitle: "Ada Example" });
    expect((withSubtitle.lines[1]?.firstElementChild as Element).textContent).toBe("Ada Example");
    await withSubtitle.dispose();

    const empty = await render({ subtitle: null, lastMessage: null });
    const line2 = empty.lines[1] as HTMLElement;
    expect((line2.firstElementChild as Element).textContent).toBe("");
    expect(classesOf(line2)).toContain("min-h-5");
    expect(line2.lastElementChild?.getAttribute("aria-hidden")).toBe("true");
    await empty.dispose();
  });

  test("swipes a chat it cannot archive to Mute, and an archivable one to Rename and Archive", async () => {
    const muted: string[] = [];
    const actionLabels = (row: HTMLElement) =>
      Array.from(row.querySelectorAll("button"))
        .slice(0, -1)
        .map((button) => (button as unknown as HTMLElement).textContent);
    swipeSide = "trailing";
    try {
      const group = await render({
        swipeEnabled: true,
        onToggleRead: () => {},
        onMute: () => muted.push("mute"),
      });
      expect(swipeOptions?.enabled).toBe(true);
      expect(actionLabels(group.row)).toEqual(["Mute"]);
      swipeOptions?.onTrailingCommit();
      expect(muted).toEqual(["mute"]);
      await group.dispose();

      const agent = await render({
        swipeEnabled: true,
        onToggleRead: () => {},
        onArchive: () => muted.push("archive"),
        onMute: () => muted.push("mute"),
      });
      expect(actionLabels(agent.row)).toEqual(["Rename", "Archive"]);
      swipeOptions?.onTrailingCommit();
      expect(muted).toEqual(["mute", "archive"]);
      await agent.dispose();

      // Nothing to archive or mute (a question row): no swipe at all.
      const question = await render({ swipeEnabled: true, onToggleRead: () => {} });
      expect(swipeOptions?.enabled).toBe(false);
      await question.dispose();
    } finally {
      swipeSide = null;
    }
  });

  test("keeps the highlighted row opaque so the parked swipe actions never show through", async () => {
    // The row the user just came back to from its chat is highlighted. A
    // see-through tint there showed the Unread action beneath the row, as
    // if the back had swiped it open.
    const { row, dispose } = await render({ highlighted: true, swipeEnabled: true });
    const surface = row.querySelector("button") as unknown as Element;
    const backgrounds = classesOf(surface).filter((name) => name.startsWith("bg-"));

    expect(backgrounds).toHaveLength(1);
    expect(backgrounds[0]).not.toMatch(/\/\d+$/);
    expect(backgrounds[0]).toContain("var(--color-background)");
    await dispose();
  });
});
