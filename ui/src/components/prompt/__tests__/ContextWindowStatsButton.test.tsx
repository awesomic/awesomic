import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ButtonHTMLAttributes, HTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { act, createContext, useContext, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { ContextWindowStats } from "../../../lib/context-window-stats";

mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

let rejectMonthlyUsage = false;
let hasMonthlyUsageRow = true;
let hasTeam = true;
const fetchTeamUsage = mock(async () => {
  if (rejectMonthlyUsage) throw new Error("usage unavailable");
  return {
    team: hasTeam ? { id: "team-1", name: "Awesomic" } : null,
    me: hasTeam && hasMonthlyUsageRow ? { spendUsd: 42.5 } : null,
  };
});
const usageApiModule = { fetchTeamUsage };
mock.module("../../../api/usage", () => usageApiModule);
mock.module(new URL("../../../api/usage.ts", import.meta.url).pathname, () => usageApiModule);

let onPopoverOpenChange: ((open: boolean) => void) | undefined;
interface PopoverMockContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  triggerRef: { current: HTMLButtonElement | null };
}
const PopoverMockContext = createContext<PopoverMockContextValue | null>(null);

import * as __uiActual from "../../ui";

const popoverModule = {
  ...__uiActual,
  Popover: ({ children, onOpenChange }: { children?: ReactNode; onOpenChange?: (open: boolean) => void }) => {
    const [open, setOpenState] = useState(false);
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const setOpen = (nextOpen: boolean) => {
      setOpenState(nextOpen);
      onOpenChange?.(nextOpen);
    };
    onPopoverOpenChange = setOpen;

    // biome-ignore lint/correctness/useExhaustiveDependencies: the test double intentionally binds the current mock callback.
    useEffect(() => {
      if (!open) return;
      const closeOnEscape = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        setOpen(false);
        triggerRef.current?.focus();
      };
      document.addEventListener("keydown", closeOnEscape);
      return () => document.removeEventListener("keydown", closeOnEscape);
    }, [open]);

    return <PopoverMockContext.Provider value={{ open, setOpen, triggerRef }}>{children}</PopoverMockContext.Provider>;
  },
  PopoverContent: ({
    children,
    side: _side,
    align: _align,
    ...props
  }: HTMLAttributes<HTMLDivElement> & { side?: string; align?: string }) => {
    const popover = useContext(PopoverMockContext);
    return (
      <div role="dialog" data-state={popover?.open ? "open" : "closed"} hidden={!popover?.open} {...props}>
        {children}
      </div>
    );
  },
  PopoverTrigger: ({ children, onClick, onKeyDown, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => {
    const popover = useContext(PopoverMockContext);
    const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      onKeyDown?.(event);
      if (event.defaultPrevented || (event.key !== "Enter" && event.key !== " ")) return;
      // Linkedom does not synthesize the click a browser emits for keyboard-activated buttons.
      event.preventDefault();
      popover?.setOpen(!popover.open);
    };
    return (
      <button
        type="button"
        ref={(node) => {
          if (popover) popover.triggerRef.current = node;
        }}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) popover?.setOpen(!popover.open);
        }}
        onKeyDown={handleKeyDown}
        {...props}
      >
        {children}
      </button>
    );
  },
};
mock.module(new URL("../../ui/index.ts", import.meta.url).pathname, () => popoverModule);

afterAll(() => {
  mock.restore();
});

const { ContextWindowStatsButton } = await import("../ContextWindowStatsButton");
const originalDateNow = Date.now;

const neutralStats: ContextWindowStats = {
  usedTokens: 1_200,
  maxTokens: 200_000,
  usedPercent: 0.6,
  usedLabel: "1.2k",
  maxLabel: "200.0k",
  percentLabel: "0.6%",
  omittedToolResultTokens: 0,
  omittedToolResultLabel: null,
  omittedToolResultCount: 0,
  latestUsage: null,
  pricingThreshold: null,
  segments: [],
  tone: "neutral",
};

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let mountedRoot: Root | null = null;

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    Element: typeof Element;
    Node: typeof Node;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  return globals.document.getElementById("root") as HTMLElement;
}

describe("ContextWindowStatsButton", () => {
  beforeEach(() => {
    fetchTeamUsage.mockClear();
    rejectMonthlyUsage = false;
    hasMonthlyUsageRow = true;
    hasTeam = true;
    onPopoverOpenChange = undefined;
  });

  afterEach(() => {
    Date.now = originalDateNow;
    if (mountedRoot) {
      act(() => mountedRoot?.unmount());
      mountedRoot = null;
    }
  });

  test("loads and forwards the current user's monthly usage when the popover opens", async () => {
    const container = installDom();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(<ContextWindowStatsButton stats={neutralStats} />);
    });

    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
    });

    expect(fetchTeamUsage).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).toContain("Monthly usage");
    expect(container.innerHTML).toContain("$42.50 total");

    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
    });
    expect(fetchTeamUsage).toHaveBeenCalledTimes(1);
  });

  test("opens from the keyboard and returns focus to the trigger when Escape closes the popover", async () => {
    const container = installDom();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(<ContextWindowStatsButton stats={neutralStats} />);
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Open context window usage: 0.6%"]');
    const popover = container.querySelector<HTMLElement>('[role="dialog"]');
    expect(trigger?.tagName).toBe("BUTTON");
    expect(popover?.dataset.state).toBe("closed");

    const focus = mock(() => {});
    if (!trigger) throw new Error("Expected context popover trigger");
    trigger.focus = focus;

    await act(async () => {
      const enter = new window.Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(enter, "key", { value: "Enter" });
      trigger.dispatchEvent(enter);
      await Promise.resolve();
    });
    expect(popover?.dataset.state).toBe("open");

    await act(async () => {
      const escapeEvent = new window.Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(escapeEvent, "key", { value: "Escape" });
      document.dispatchEvent(escapeEvent);
      await Promise.resolve();
    });
    expect(popover?.dataset.state).toBe("closed");
    expect(focus).toHaveBeenCalledTimes(1);
  });

  test("forwards the billed session spend without waiting for the monthly request", () => {
    const html = renderToString(<ContextWindowStatsButton stats={neutralStats} sessionSpendUsd={4.25} />);

    expect(html).toContain("This chat");
    expect(html).toContain("$4.25");
  });

  test("clears a cached monthly total when refresh fails", async () => {
    let nowMs = 100_000;
    Date.now = () => nowMs;
    const container = installDom();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(<ContextWindowStatsButton stats={neutralStats} />);
    });
    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
    });
    expect(container.innerHTML).toContain("$42.50 total");

    rejectMonthlyUsage = true;
    nowMs += 30_001;
    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
    });

    expect(container.innerHTML).toContain("Unavailable");
    expect(container.innerHTML).not.toContain("$42.50 total");

    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
    });
    expect(fetchTeamUsage).toHaveBeenCalledTimes(3);
  });

  test("shows a zero total for a team user without a monthly usage row", async () => {
    hasMonthlyUsageRow = false;
    const container = installDom();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(<ContextWindowStatsButton stats={neutralStats} />);
    });
    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
    });

    expect(container.innerHTML).toContain("$0.00 total");
    expect(container.innerHTML).not.toContain("Unavailable");
  });

  test("keeps the total unavailable when there is no team usage report", async () => {
    hasTeam = false;
    const container = installDom();
    mountedRoot = createRoot(container);
    await act(async () => {
      mountedRoot?.render(<ContextWindowStatsButton stats={neutralStats} />);
    });
    await act(async () => {
      onPopoverOpenChange?.(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchTeamUsage).toHaveBeenCalledTimes(1);
    expect(container.innerHTML).toContain("Unavailable");
  });

  test("renders a bordered pill with a progress ring for the context popover", () => {
    const html = renderToString(
      <ContextWindowStatsButton
        stats={{
          usedTokens: 137_300,
          maxTokens: 258_400,
          usedPercent: 53.13467492260062,
          usedLabel: "137.3k",
          maxLabel: "258.4k",
          percentLabel: "53.1%",
          omittedToolResultTokens: 0,
          omittedToolResultLabel: null,
          omittedToolResultCount: 0,
          latestUsage: null,
          pricingThreshold: null,
          segments: [
            {
              id: "system",
              label: "System",
              tokens: 1_200,
              tokenLabel: "1.2k",
              percentOfWindow: 0.46439628482972134,
              percentLabel: "0.5%",
            },
            {
              id: "chat",
              label: "Chat",
              tokens: 136_100,
              tokenLabel: "136.1k",
              percentOfWindow: 52.6702786377709,
              percentLabel: "52.7%",
            },
          ],
          tone: "neutral",
        }}
      />,
    );

    expect(html).toContain("Open context window usage: 53.1%");
    expect(html).toContain("<svg");
    expect(html).toContain("rounded-md");
    expect(html).toContain("border-input");
    expect(html).toContain("h-6 w-6");
    expect(html).toContain("text-muted-foreground");
  });

  test("shows a bounded Skills loaded list without claiming skill token usage", () => {
    const pathologicalName = `Long-${"x".repeat(300)}`;
    const html = renderToString(
      <ContextWindowStatsButton
        stats={neutralStats}
        loadedSkills={[
          { id: "skill-1", slug: "ship-loop", name: "Ship loop" },
          { id: "skill-2", slug: "visual-review", name: pathologicalName },
          { id: "skill-3", slug: "research", name: "Research" },
          { id: "skill-4", slug: "frontend", name: "Frontend" },
          { id: "skill-5", slug: "qa", name: "QA" },
          { id: "skill-6", slug: "review", name: "Review" },
        ]}
      />,
    );

    expect(html).toContain("Skills loaded");
    expect(html).toContain("Ship loop");
    expect(html).toContain(pathologicalName);
    expect(html).toContain("max-w-full");
    expect(html).toContain("truncate");
    expect(html).toMatch(/\+<!-- -->2<!-- --> more/);
    expect(html).toContain("More skills loaded");
    expect(html).toContain("QA");
    expect(html).toContain("Review");
    expect(html).not.toContain("tokens");
  });

  test("omits the Skills loaded section when the session has no skills", () => {
    const html = renderToString(<ContextWindowStatsButton stats={neutralStats} loadedSkills={[]} />);
    expect(html).not.toContain("Skills loaded");
  });

  test("clamps the progress ring at a full sweep for over-limit estimates", () => {
    const html = renderToString(
      <ContextWindowStatsButton
        stats={{
          usedTokens: 120,
          maxTokens: 100,
          usedPercent: 120,
          usedLabel: "120",
          maxLabel: "100",
          percentLabel: "120.0%",
          omittedToolResultTokens: 0,
          omittedToolResultLabel: null,
          omittedToolResultCount: 0,
          latestUsage: null,
          pricingThreshold: null,
          segments: [],
          tone: "danger",
        }}
      />,
    );

    expect(html).toContain("Open context window usage: 120.0%");
    expect(html).toContain("<svg");
    expect(html).toContain("text-destructive");
    expect(html).toContain("37.69911184307752 0");
  });
});
