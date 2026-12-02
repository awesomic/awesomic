import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { ContextCompactionState } from "../../../lib/context-compaction-state";

mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

afterAll(() => {
  mock.restore();
});

const { ContextWindowStatsCard } = await import("../ContextWindowStatsCard");
let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("ContextWindowStatsCard", () => {
  test("renders the current user's total monthly usage", () => {
    const html = renderToString(
      <ContextWindowStatsCard
        stats={{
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
        }}
        monthlyUsageUsd={42.5}
      />,
    );

    expect(html).toContain("Monthly usage");
    expect(html).toContain("$42.50 total");
    expect(html).toContain("Your total cost this month.");
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-atomic="true"');
  });

  test("renders billed session spend as the first usage row", () => {
    const html = renderToString(
      <ContextWindowStatsCard stats={baseStats()} sessionSpendUsd={4.25} monthlyUsageUsd={42.5} />,
    );

    expect(html).toContain("This chat");
    expect(html).toContain("$4.25");
    expect(html.indexOf("This chat")).toBeLessThan(html.indexOf("Monthly usage"));
  });

  test("a chat whose only cost so far is an app call shows it, never as $0.00", () => {
    const html = renderToString(<ContextWindowStatsCard stats={baseStats()} sessionSpendUsd={0.0006} />);

    expect(html).toContain("This chat");
    expect(html).toContain("&lt;$0.01");
    expect(html).not.toContain("$0.00");
  });

  test("hides the session spend row when no billed spend is available", () => {
    const html = renderToString(<ContextWindowStatsCard stats={baseStats()} sessionSpendUsd={null} />);

    expect(html).not.toContain("This chat");
  });

  test("renders context labels, single segmented bar, and per-category breakdown", () => {
    const html = renderToString(
      <ContextWindowStatsCard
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
          latestUsage: {
            model: "gpt-5.5",
            maxTokens: 1_050_000,
            maxLabel: "1.05M",
            inputTokens: 988_165,
            inputLabel: "988.2k",
            inputPercentOfWindow: 94.111,
            inputPercentLabel: "94.1%",
            outputTokens: 76_608,
            outputLabel: "76.6k",
            reasoningTokens: 22_194,
            reasoningLabel: "22.2k",
            cacheReadInputTokens: 10_798_976,
            cacheReadInputLabel: "10.8M",
          },
          pricingThreshold: {
            label: "OpenAI long-context pricing",
            tokens: 272_000,
            tokenLabel: "272.0k",
            active: true,
          },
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
              tokens: 109_200,
              tokenLabel: "109.2k",
              percentOfWindow: 42.26006191950465,
              percentLabel: "42.3%",
            },
            {
              id: "design_md",
              label: "Design.md",
              tokens: 26_900,
              tokenLabel: "26.9k",
              percentOfWindow: 10.4,
              percentLabel: "10.4%",
            },
          ],
          tone: "neutral",
        }}
      />,
    );

    expect(html).toContain(">Context<");
    expect(html).toContain("Estimated transcript, excluding raw media payloads.");
    expect(html).not.toContain("System + Chat + Design.md");
    expect(html).toContain("137.3k");
    expect(html).toContain("258.4k");
    expect(html).toContain("System");
    expect(html).toContain("Chat");
    expect(html).toContain("Design.md");
    expect(html).toContain("Last turn input");
    expect(html).toContain("988.2k");
    expect(html).toContain("of ");
    expect(html).toContain("1.05M");
    expect(html).toContain(" window");
    expect(html).toContain("cached read");
    expect(html).toContain("10.8M");
    expect(html).toContain("OpenAI long-context pricing");
    expect(html).toContain("Active");
    expect(html).toContain("272.0k");
    expect(html).not.toContain("Skills");
    expect(html).toContain("53.1%");
    expect(html.match(/role="img"/g)?.length ?? 0).toBe(1);
  });

  test("keeps a labeled compaction footer mounted for viewer states and leaves receipts viewable", () => {
    const html = renderToString(
      <ContextWindowStatsCard
        stats={{
          ...baseStats(),
          compaction: {
            state: {
              kind: "read_only",
              action: null,
              actionLabel: "View only",
              description: "Only project editors can compact this chat's context.",
              actionDisabled: true,
              canCompact: false,
              announcement: "",
            },
            latestReceipt: {
              boundarySeq: 10,
              summary: "Keep the current architecture.",
              trigger: "auto",
              requestId: null,
              createdAt: "2026-07-27T08:00:00.000Z",
              historicalBeforeTokens: 10_000,
              historicalBeforeLabel: "10.0k",
              historicalAfterTokens: 2_000,
              historicalAfterLabel: "2.0k",
            },
          },
        }}
      />,
    );

    expect(html).toContain('<section aria-label="Context compaction status"');
    expect(html).toContain("View only");
    expect(html).toContain("Only project editors");
    expect(html).toContain("Context compacted");
    expect(html).toContain("View recap");
    expect(html.match(/aria-live="polite"/g)).toHaveLength(1);
  });

  test("pins the compaction footer in a popover, and puts it after the last section on the phone card", () => {
    const stats = {
      ...baseStats(),
      compaction: {
        state: {
          kind: "read_only" as const,
          action: null,
          actionLabel: "View only",
          description: "Only project editors can compact this chat's context.",
          actionDisabled: true,
          canCompact: false,
          announcement: "",
        },
        latestReceipt: null,
      },
    };
    const footer = (html: string) =>
      html.match(/<section aria-label="Context compaction status" class="([^"]*)"/)?.[1] ?? "";

    expect(footer(renderToString(<ContextWindowStatsCard stats={stats} />))).toContain("sticky");
    expect(footer(renderToString(<ContextWindowStatsCard stats={stats} compactionPlacement="inline" />))).not.toContain(
      "sticky",
    );
  });

  test("focuses the stable Try again action when an immediate failure arrives", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    let focusedElement: Element | null = null;
    window.HTMLElement.prototype.focus = function focus(): void {
      focusedElement = this;
    };
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);

    await act(async () => {
      mountedRoot?.render(
        <ContextWindowStatsCard
          stats={{
            ...baseStats(),
            compaction: {
              state: {
                kind: "failure",
                action: "immediate",
                actionLabel: "Try again",
                description: "Context compaction timed out. Try again.",
                actionDisabled: false,
                canCompact: true,
                announcement: "Context compaction timed out. Try again.",
              },
              latestReceipt: null,
            },
          }}
          onCompact={() => {}}
        />,
      );
    });

    const action = container.querySelector<HTMLButtonElement>('[data-context-compaction-action="true"]');
    expect(action?.textContent).toContain("Try again");
    expect(focusedElement).toBe(action);
  });

  test("does not focus a disabled cooldown action or re-announce each countdown tick", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    let focusedElement: Element | null = null;
    window.HTMLElement.prototype.focus = function focus(): void {
      focusedElement = this;
    };
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    const renderCooldown = async (seconds: number) => {
      await act(async () => {
        mountedRoot?.render(
          <ContextWindowStatsCard
            stats={{
              ...baseStats(),
              compaction: {
                state: {
                  kind: "failure",
                  action: "immediate",
                  actionLabel: `Try again in ${seconds}s`,
                  description: `Context compaction is temporarily unavailable. Try again in ${seconds} seconds.`,
                  actionDisabled: true,
                  canCompact: false,
                  announcement: "Context compaction is temporarily unavailable. Try again in 60 seconds.",
                },
                latestReceipt: null,
              },
            }}
            onCompact={() => {}}
          />,
        );
      });
    };

    await renderCooldown(60);
    const liveRegion = container.querySelector('[aria-live="polite"][aria-atomic="true"]');
    expect(focusedElement).toBeNull();
    expect(liveRegion?.textContent).toBe("Context compaction is temporarily unavailable. Try again in 60 seconds.");

    await renderCooldown(59);
    expect(focusedElement).toBeNull();
    expect(container.querySelector('[aria-live="polite"][aria-atomic="true"]')).toBe(liveRegion);
    expect(liveRegion?.textContent).toBe("Context compaction is temporarily unavailable. Try again in 60 seconds.");
  });

  test("keeps the same focused action and one atomic live region across schedule and cancel states", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    let focusedElement: Element | null = null;
    window.HTMLElement.prototype.focus = function focus(): void {
      focusedElement = this;
    };
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing test root");
    mountedRoot = createRoot(container);
    const renderState = async (state: ContextCompactionState) => {
      await act(async () => {
        mountedRoot?.render(
          <ContextWindowStatsCard
            stats={{ ...baseStats(), compaction: { state, latestReceipt: null } }}
            onCompact={() => {}}
          />,
        );
      });
    };

    await renderState({
      kind: "busy",
      action: "schedule",
      actionLabel: "Compact before the agent continues",
      description: "Schedule a continuity recap for the next safe pre-turn boundary.",
      actionDisabled: false,
      canCompact: true,
      announcement: "",
    });
    const action = container.querySelector<HTMLButtonElement>('[data-context-compaction-action="true"]');
    action?.focus();

    await renderState({
      kind: "deferred",
      action: "cancel",
      actionLabel: "Cancel scheduled compaction",
      description: "The context meter stays unchanged until compaction commits.",
      actionDisabled: false,
      canCompact: true,
      announcement: "Compaction scheduled.",
    });

    const updatedAction = container.querySelector<HTMLButtonElement>('[data-context-compaction-action="true"]');
    expect(updatedAction).toBe(action);
    expect(focusedElement).toBe(action);
    expect(container.querySelectorAll('[aria-live="polite"][aria-atomic="true"]')).toHaveLength(1);
  });
});

function baseStats() {
  return {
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
    tone: "neutral" as const,
  };
}
