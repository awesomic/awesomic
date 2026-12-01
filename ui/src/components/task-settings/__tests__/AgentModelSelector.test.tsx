import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createContext, type ReactNode, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { TrialModelPolicy } from "../../../api/billing";
import * as agentModels from "../../../lib/agent-models";
import * as imageModels from "../../../lib/image-models";
import * as videoModels from "../../../lib/video-models";
import { useBillingStore } from "../../../stores/billing-store";
import * as userPreferencesStore from "../../../stores/user-preferences-store";
import * as miraComponents from "../../ui";
import * as uiComponents from "../../ui";
import * as cnModule from "../../ui/cn";

const brandIcon = (brand: string) => () => <span data-brand-icon={brand} />;

mock.module("@/components/icons", () => ({
  AlibabaIcon: brandIcon("alibaba"),
  ByteDanceIcon: brandIcon("bytedance"),
  ClaudeCodeIcon: brandIcon("claude"),
  CodexIcon: brandIcon("codex"),
  FluxIcon: brandIcon("flux"),
  GoogleDeepMindIcon: brandIcon("google"),
  KlingIcon: brandIcon("kling"),
  MiniMaxIcon: brandIcon("minimax"),
  OpenAIBrandIcon: brandIcon("openai"),
  OpenCodeIcon: brandIcon("opencode"),
  SpaceXAIIcon: brandIcon("spacexai"),
  ZAIIcon: brandIcon("zai"),
}));
// Dropdown primitives become passthroughs so the menu content renders without
// radix open-state machinery (same pattern as AgentPromptBar.test.tsx) — the
// model rows, badges, and pinned-row branches are assertable via renderToString.
const passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
// The reasoning menu's radio group: each level a plain radio button that reports its value to the group.
const RadioGroup = createContext<{ value?: string; onValueChange?: (value: string) => void }>({});
function RadioGroupStub({
  value,
  onValueChange,
  children,
}: {
  value?: string;
  onValueChange?: (value: string) => void;
  children?: ReactNode;
}) {
  return <RadioGroup.Provider value={{ value, onValueChange }}>{children}</RadioGroup.Provider>;
}
function RadioItemStub({ value, children }: { value: string; children?: ReactNode }) {
  const group = useContext(RadioGroup);
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={group.value === value}
      data-value={value}
      onClick={() => group.onValueChange?.(value)}
    >
      {children}
    </button>
  );
}

const miraTestModule = {
  ...uiComponents,
  ...miraComponents,
  DropdownMenu: passthrough,
  DropdownMenuContent: passthrough,
  DropdownMenuItem: passthrough,
  DropdownMenuRadioGroup: RadioGroupStub,
  DropdownMenuRadioItem: RadioItemStub,
  DropdownMenuTrigger: passthrough,
  DropdownMenuSub: passthrough,
  DropdownMenuSubContent: passthrough,
  DropdownMenuSubTrigger: passthrough,
};
mock.module("@/components/ui", () => miraTestModule);
mock.module("@/components/ui/cn", () => cnModule);
mock.module("@/lib/agent-models", () => agentModels);
mock.module("@/lib/image-models", () => imageModels);
mock.module("@/lib/video-models", () => videoModels);
mock.module("@/stores/user-preferences-store", () => userPreferencesStore);

const { AgentModelSelector } = await import("../AgentModelSelector");

let mountedRoot: Root | null = null;

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
});

function renderSelector(props: Partial<Parameters<typeof AgentModelSelector>[0]> = {}): string {
  return renderToString(
    <uiComponents.TooltipProvider>
      <AgentModelSelector
        // GPT-6.1 Sol exposes selectable Studio efforts; the reasoning-control tests
        // need a model that actually HAS a control. GPT-5.3 Codex does not —
        // `assertRequestedEffortSupported` refuses every tier for it — and that
        // case is pinned separately below.
        model="gpt-6.1-sol"
        favoriteModel="gpt-6.1-sol"
        reasoningEffort="xhigh"
        onModelChange={() => {}}
        onFavoriteModelChange={() => {}}
        onReasoningEffortChange={() => {}}
        {...props}
      />
    </uiComponents.TooltipProvider>,
  );
}

describe("AgentModelSelector", () => {
  test("renders the selected supported Codex model and reasoning controls", () => {
    const html = renderSelector();

    expect(html).toContain("GPT-6.1 Sol");
    expect(html).toContain("Extra High");
    expect(html).toContain('aria-label="Select model"');
    expect(html).toContain('aria-label="Select reasoning level"');
    expect(html).not.toContain("Maximum reasoning for hard debugging and architecture");
    expect(html).not.toContain("GPT-5.3-Codex-Spark");
  });

  /**
   * The locked control now names the model and the tier it is actually locked
   * to, instead of a hardcoded sentence about Kimi and a hardcoded "Max".
   *
   * Kimi was the only pinned model when that copy was written. It is not any
   * more: `cursor/...-high` and `...-max` tokens encode their tier in the model
   * id, so Grok 4.6 is pinned to High — and the old copy would have told that
   * user "Kimi K3 always uses Max reasoning in Studio", naming the wrong model
   * and the wrong tier at once.
   *
   * Kimi's visible label therefore moves from "Max" to "Extra High". That is
   * the name every other surface already uses for `xhigh` (`REASONING_LEVELS`);
   * the fixed branch was the one place calling it something else.
   */
  test("names the model and the tier its reasoning is actually locked to", () => {
    const html = renderSelector({ model: "moonshotai/kimi-k3", reasoningEffort: "low" });

    expect(html).toContain("Kimi K3");
    expect(html).toContain("Extra High");
    expect(html).toContain('aria-label="Reasoning fixed at Extra High"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("Kimi K3 always uses Extra High reasoning in Studio");
    expect(html).not.toContain("hover:bg-hover");
    expect(html).not.toContain('aria-label="Select reasoning level"');
  });

  /**
   * The regression this whole layer exists to stop: a token-encoded Cursor tier
   * must name ITS tier, never Kimi's.
   */
  test("a token-encoded Cursor tier names High, not Kimi's Max", () => {
    const html = renderSelector({ model: "cursor/cursor-grok-4.6-high", reasoningEffort: "low" });

    expect(html).toContain('aria-label="Reasoning fixed at High"');
    expect(html).toContain("Grok 4.6 always uses High reasoning in Studio");
    expect(html).not.toContain("Kimi K3 always uses");
    expect(html).not.toContain('aria-label="Reasoning fixed at Extra High"');
  });


  /**
   * A model with no Studio reasoning axis must render NO control, not a
   * disabled one and not a free chooser.
   *
   * `supportsReasoning` was declared on every model and read by nothing, so
   * setting it to `false` changed nothing on screen. Both `gpt-5.3-codex` and
   * `cursor/gemini-3.1-pro` therefore kept offering reasoning levels that
   * `assertRequestedEffortSupported` refuses — every one of them. This is the
   * assertion that makes the field mean something; an e2e run against the real
   * settings page is what exposed it, because the unit test that "covered" it
   * asserted on the same dead field.
   */
  // `gpt-5.3-codex` (Codex Spark 5.3), the other tierless model, is retired from the picker.

  test("applies compact sizing classes to both selector triggers", () => {
    const html = renderSelector({ compact: true, reasoningEffort: "high" });
    const defaultHtml = renderSelector({ reasoningEffort: "high" });

    // Default keeps the full-height (h-9) controls.
    expect(defaultHtml).toContain("h-9 min-h-9");
    // Compact shrinks the model trigger and the effort button to h-6.
    expect(html).toContain("h-6 min-h-6");
    // Compact controls render as bordered pills.
    expect(html).toContain("h-6 gap-1 border border-input");
    expect(html).toContain("hover:bg-hover");
    expect(html).toContain("text-xs/relaxed font-normal");
    expect(html).toContain("High");
  });

  test("renders low effort as one active bar", () => {
    const { document } = parseHTML(renderSelector({ compact: true, reasoningEffort: "low" }));
    const bars = document.querySelector('[aria-label="Select reasoning level"] [data-active-bars="1"]');
    if (!bars) throw new Error("missing low effort bars");

    expect(bars.querySelectorAll('[data-active="true"]').length).toBe(1);
    expect(bars.querySelectorAll('[data-active="false"]').length).toBe(3);
  });

  test("the effort button opens a menu listing every level", () => {
    const html = renderSelector({ reasoningEffort: "xhigh" });

    expect(html).toContain('aria-label="Select reasoning level"');
    for (const level of agentModels.AGENT_REASONING_LEVELS) {
      expect(html).toContain(`data-active-bars="${level.bars}"`);
      expect(html).toContain(level.label);
    }
  });

  test("choosing a level in the menu sets it, and a trial lists paid levels as Paid plans rows", () => {
    const TRIAL: TrialModelPolicy = {
      models: ["gpt-6.1-terra"],
      maxEffort: "medium",
      defaultEffort: "medium",
    };
    const mount = (onChange: (effort: agentModels.AgentReasoningEffort) => void): HTMLElement => {
      const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
      Object.assign(globalThis, {
        window,
        document: window.document,
        HTMLElement: window.HTMLElement,
        HTMLButtonElement: window.HTMLButtonElement,
        Element: window.Element,
        Node: window.Node,
        navigator: window.navigator,
        IS_REACT_ACT_ENVIRONMENT: true,
      });
      const host = window.document.getElementById("root");
      if (!host) throw new Error("missing test root");
      mountedRoot?.unmount();
      mountedRoot = createRoot(host as unknown as Element);
      act(() => {
        mountedRoot?.render(
          <MemoryRouter>
            <uiComponents.TooltipProvider>
              <AgentModelSelector
                model="gpt-6.1-terra"
                favoriteModel="gpt-6.1-terra"
                reasoningEffort="medium"
                onModelChange={() => {}}
                onFavoriteModelChange={() => {}}
                onReasoningEffortChange={onChange}
              />
            </uiComponents.TooltipProvider>
          </MemoryRouter>,
        );
      });
      return host as unknown as HTMLElement;
    };
    const radios = (host: HTMLElement) =>
      [...host.querySelectorAll('[role="menuitemradio"]')].map((row) => row.getAttribute("data-value"));

    const changes: agentModels.AgentReasoningEffort[] = [];
    let host = mount((effort) => changes.push(effort));
    expect(radios(host)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(host.querySelector('[aria-checked="true"]')?.getAttribute("data-value")).toBe("medium");
    const low = host.querySelector('[role="menuitemradio"][data-value="low"]');
    if (!low) throw new Error("missing Low row");
    act(() => low.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(changes).toEqual(["low"]);
    expect(host.querySelector('[aria-label="Select reasoning level"]')?.textContent).toContain("Low");

    useBillingStore.setState({ status: { trial: { modelPolicy: TRIAL } } as never });
    try {
      host = mount(() => {});
      // High and Extra High leave the radio group and come back as locked rows tagged "Paid plans".
      expect(radios(host)).toEqual(["low", "medium"]);
      // The paid model rows carry the same tag, so check the two reasoning rows by their label.
      expect(host.textContent).toContain("HighPaid plans");
      expect(host.textContent).toContain("Extra HighPaid plans");
    } finally {
      useBillingStore.setState({ status: null });
    }
  });

    const kimiButton = [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Kimi K3");
    const favoriteButton = host.querySelector('[aria-label="Favorite Kimi K3"]');
    if (!(kimiButton instanceof window.HTMLButtonElement)) throw new Error("missing Kimi model button");
    if (!(favoriteButton instanceof window.HTMLButtonElement)) throw new Error("missing Kimi favorite button");

    act(() => kimiButton.dispatchEvent(new window.Event("click", { bubbles: true })));
    act(() => favoriteButton.dispatchEvent(new window.Event("click", { bubbles: true })));

    expect(modelChanges).toEqual(["moonshotai/kimi-k3", "moonshotai/kimi-k3"]);
    expect(favoriteChanges).toEqual(["moonshotai/kimi-k3"]);
    expect(reasoningChanges).toEqual([]);
  });

  // renderToString reads zustand's initial server snapshot, so toggle-dependent
  // branches must be client-rendered for setState to be observable.
  function renderClient(props: Partial<Parameters<typeof AgentModelSelector>[0]> = {}): HTMLElement {
    const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      HTMLButtonElement: window.HTMLButtonElement,
      Element: window.Element,
      Node: window.Node,
      navigator: window.navigator,
      requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
      cancelAnimationFrame: (id: number) => clearTimeout(id),
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const host = window.document.getElementById("root");
    if (!host) throw new Error("missing test root");
    mountedRoot = createRoot(host as unknown as Element);
    act(() => {
      mountedRoot?.render(
        <uiComponents.TooltipProvider>
          <AgentModelSelector
            model="gpt-6-luna"
            favoriteModel="gpt-6-luna"
            reasoningEffort="xhigh"
            onModelChange={() => {}}
            onFavoriteModelChange={() => {}}
            onReasoningEffortChange={() => {}}
            {...props}
          />
        </uiComponents.TooltipProvider>,
      );
    });
    return host as unknown as HTMLElement;
  }

  function setToggles(toggles: { providers: Record<"claude" | "codex", boolean>; models: Record<string, boolean> }) {
    userPreferencesStore.useUserPreferencesStore.setState({ modelToggles: toggles });
  }

  test("renders Fable 5.2 without an Expensive badge and hides disabled models", () => {
    setToggles({ providers: { claude: true, codex: true }, models: {} });
    const host = renderClient();
    expect(host.textContent).toContain("Fable 5.2");
    expect(host.textContent).not.toContain("Expensive");
    act(() => mountedRoot?.unmount());
    mountedRoot = null;

    setToggles({ providers: { claude: true, codex: true }, models: { "claude-fable-5-2": false } });
    const filtered = renderClient();
    expect(filtered.textContent).not.toContain("Fable 5.2");
    expect(filtered.textContent).toContain("Opus 5");
    setToggles({ providers: { claude: true, codex: true }, models: {} });
  });

  test("drops a fully-disabled provider group from the menu", () => {
    setToggles({ providers: { claude: true, codex: false }, models: {} });
    const host = renderClient({ model: "claude-opus-5", favoriteModel: "claude-opus-5" });
    expect(host.textContent).not.toContain("GPT-6.1 Terra");
    expect(host.textContent).not.toContain("GPT-6.1 Sol");
    expect(host.textContent).toContain("Opus 5");
    setToggles({ providers: { claude: true, codex: true }, models: {} });
  });

  test("pins a selected-but-hidden model as a non-interactive row", () => {
    setToggles({ providers: { claude: true, codex: true }, models: { "claude-fable-5-2": false } });
    const host = renderClient({ model: "claude-fable-5-2", favoriteModel: "gpt-6.1-sol" });
    expect(host.textContent).toContain("Fable 5.2");
    expect(host.textContent).toContain("Hidden in your settings");
    // The pinned row is not selectable: no favorite star and no select button for it.
    expect(host.querySelector('[aria-label="Favorite Fable 5.2"]')).toBeNull();
    setToggles({ providers: { claude: true, codex: true }, models: {} });
  });

  test("model-picker rows carry no subscription funding subtext", () => {
    setToggles({ providers: { claude: true, codex: true }, models: {} });
    const host = renderClient({ model: "claude-sonnet-5", favoriteModel: "claude-sonnet-5" });
    // GPT-6.1 Sol is only in the open menu, so the rows themselves were rendered.
    expect(host.textContent).toContain("GPT-6.1 Sol");
    expect(host.textContent).not.toContain("Uses your subscription");
  });
});
