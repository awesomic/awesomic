import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type KeyboardEvent, Profiler, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { AgentFusionProvider } from "../../../lib/agent-fusion-ui";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../../../lib/agent-model-toggles";
import {
  agentModelListKeyChange,
  buildComposerMentionSuggestions,
  type ComposerMentionSuggestion,
  composerMentionAgents,
} from "../../../lib/composer-mention-suggestions";
import { ComposerMentionMenu, composerMentionMenuSide, useComposerMentionMenuNavigation } from "../ComposerMentionMenu";

const agents: ComposerMentionSuggestion[] = [
  {
    type: "agent",
    key: "agent-codex",
    provider: "codex",
    defaultModel: { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    hasModels: true,
    expanded: false,
  },
  {
    type: "agent",
    key: "agent-claude",
    provider: "claude",
    defaultModel: { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
    hasModels: true,
    expanded: false,
  },
];
const person: ComposerMentionSuggestion = {
  type: "person",
  key: "person-u1",
  id: "u1",
  name: "Ann Lee",
  email: "ann@x.test",
  avatarUrl: "https://cdn.test/ann.png",
};
const project: ComposerMentionSuggestion = { type: "project", key: "project-p1", id: "p1", name: "Dev Website" };

describe("ComposerMentionMenu", () => {
  test("renders each agent with its handle, provider, and a model button naming the default", () => {
    const html = renderToString(
      <ComposerMentionMenu
        suggestions={agents}
        activeIndex={0}
        onActiveIndexChange={() => {}}
        onSelect={() => {}}
        onToggleModels={() => {}}
      />,
    );

    expect(html).toContain("composer-mention-listbox-agent-codex");
    expect(html).toContain("composer-mention-listbox-agent-claude");
    expect(html).toContain("Agents");
    expect(html.replaceAll("<!-- -->", "")).toContain("@codex");
    expect(html).toContain("Claude Code");
    expect(html).toContain("GPT-6.1 Terra");
    expect(html).toContain('title="Choose a model (→)"');
    // A listbox holds options only: the pointer-only model button stays out of the tree, and
    // an option carries no aria-expanded.
    expect(html).toContain('aria-hidden="true" title="Choose a model (→)"');
    expect(html).not.toContain("aria-expanded");
    // The model choice lives in the menu, so the typed-model hint is gone.
    expect(html).not.toContain("type a model after the tag");
    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="Mentions"');
    expect(html).toContain('role="option"');
    expect(html).toContain('aria-selected="true"');
  });

  test("an expanded agent shows its model rows as options, the default marked", () => {
    const expanded: ComposerMentionSuggestion[] = [
      { ...(agents[0] as Extract<ComposerMentionSuggestion, { type: "agent" }>), expanded: true },
      {
        type: "agent-model",
        key: "agent-codex-model-gpt-6.1-sol",
        provider: "codex",
        model: { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", isDefault: false },
      },
      {
        type: "agent-model",
        key: "agent-codex-model-gpt-6.1-terra",
        provider: "codex",
        model: { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", isDefault: true },
      },
    ];
    const html = renderToString(
      <ComposerMentionMenu
        suggestions={expanded}
        activeIndex={1}
        onActiveIndexChange={() => {}}
        onSelect={() => {}}
        onToggleModels={() => {}}
      />,
    );
    expect(html).toContain('id="composer-mention-listbox-agent-codex-model-gpt-6.1-sol"');
    expect(html).toContain("GPT-6.1 Sol");
    expect(html).toContain("Default");
    expect(html).not.toContain("aria-expanded");
    // The open model list is one named group holding its model options.
    const group = /<div role="group" aria-label="@codex models">(.*)/.exec(html)?.[1] ?? "";
    expect(group).toContain('id="composer-mention-listbox-agent-codex-model-gpt-6.1-sol"');
    expect(group).toContain('id="composer-mention-listbox-agent-codex-model-gpt-6.1-terra"');
    expect(group).not.toContain('id="composer-mention-listbox-agent-codex"');
    // One Agents heading for the agent and its models.
    expect(html.match(/>Agents</g)).toHaveLength(1);
  });

  test("groups people and projects under their own headings without the agent hint", () => {
    const html = renderToString(
      <ComposerMentionMenu
        suggestions={[person, project]}
        activeIndex={1}
        onActiveIndexChange={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain("People");
    expect(html).toContain("Ann Lee");
    expect(html).toContain("ann@x.test");
    expect(html).toContain("Projects");
    expect(html).toContain("Dev Website");
    expect(html).toContain("composer-mention-listbox-project-p1");
    expect(html).not.toContain("type a model after the tag");
  });

  test("opens above the composer unless the space above is too short and below is larger", () => {
    // Chat composer at the bottom of the screen: room above.
    expect(composerMentionMenuSide({ top: 600, bottom: 700 }, 300, 800)).toBe("top");
    // Home new-chat card near the top: no room above, more below.
    expect(composerMentionMenuSide({ top: 120, bottom: 220 }, 300, 900)).toBe("bottom");
    // Short on both sides: stay above when it is the larger side.
    expect(composerMentionMenuSide({ top: 200, bottom: 300 }, 300, 400)).toBe("top");
  });

  test("renders nothing without rows", () => {
    expect(
      renderToString(
        <ComposerMentionMenu suggestions={[]} activeIndex={0} onActiveIndexChange={() => {}} onSelect={() => {}} />,
      ),
    ).toBe("");
  });

  test("moves the active option with arrows and selects it with Enter or Tab", async () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      KeyboardEvent: window.KeyboardEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    const suggestions = [...agents, project];
    const scrolled: Array<[string, unknown]> = [];
    Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value(this: HTMLElement, options: unknown) {
        scrolled.push([this.id, options]);
      },
    });

    function Harness() {
      const [selected, setSelected] = useState("");
      const navigation = useComposerMentionMenuNavigation(suggestions, (suggestion) => setSelected(suggestion.key));
      return (
        <>
          <button
            type="button"
            data-testid="editor"
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              if (navigation.onKeyDown(event.key)) event.preventDefault();
            }}
          >
            Editor
          </button>
          <span data-testid="selected">{selected}</span>
          <ComposerMentionMenu
            suggestions={suggestions}
            activeIndex={navigation.activeIndex}
            onActiveIndexChange={navigation.setActiveIndex}
            onSelect={setSelected}
          />
        </>
      );
    }

    await act(async () => root.render(<Harness />));
    const editor = container.querySelector<HTMLElement>('[data-testid="editor"]');
    if (!editor) throw new Error("missing editor");
    const dispatchKey = (key: string): void => {
      const event = new window.Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "key", { value: key });
      editor.dispatchEvent(event);
    };
    await act(async () => {
      dispatchKey("ArrowDown");
    });
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("@claude");
    await act(async () => {
      dispatchKey("Enter");
    });
    expect(container.querySelector('[data-testid="selected"]')?.textContent).toBe("agent-claude");
    await act(async () => {
      dispatchKey("ArrowUp");
    });
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("@codex");
    await act(async () => {
      dispatchKey("ArrowUp");
    });
    // Up from the first row wraps across sections to the last project row.
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("Dev Website");
    // The scrolling list follows the active row, so an arrowed-to project stays in view.
    expect(scrolled.at(-1)).toEqual(["composer-mention-listbox-project-p1", { block: "nearest" }]);
    await act(async () => {
      dispatchKey("Tab");
    });
    expect(container.querySelector('[data-testid="selected"]')?.textContent).toBe("project-p1");
    await act(async () => root.unmount());
  });

  test("Left/Right reach the caller: a toggled list starts on the row it asked for, an open one moves now", async () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    const mentionAgents = composerMentionAgents(
      ["codex", "claude"],
      agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", null),
    );
    let onKeyDown: (key: string) => boolean = () => false;
    let setQuery: (query: string | null) => void = () => {};

    function Harness() {
      const [expandedProvider, setExpandedProvider] = useState<AgentFusionProvider | null>(null);
      const [query, setQueryState] = useState<string | null>(null);
      setQuery = setQueryState;
      const pendingActiveKeyRef = useRef<string | null>(null);
      // Memoized like the real hook's list: a new array is what resets the active row.
      const suggestions = useMemo(
        () =>
          buildComposerMentionSuggestions({
            agents: mentionAgents,
            expandedProvider,
            query,
            people: [],
            projects: [{ id: "p1", name: "Dev Website" }],
          }),
        [expandedProvider, query],
      );
      const navigation = useComposerMentionMenuNavigation(suggestions, () => {}, {
        pendingActiveKeyRef,
        // The same rule as `useComposerMentions`.
        onHorizontalKey: (key, active, activateKey) => {
          const change = agentModelListKeyChange(key, active);
          if (!change) return false;
          const next = change.open ? change.provider : null;
          if (next === expandedProvider) {
            activateKey(change.activeKey);
          } else {
            pendingActiveKeyRef.current = change.activeKey;
            setExpandedProvider(next);
          }
          return true;
        },
      });
      onKeyDown = navigation.onKeyDown;
      return (
        <ComposerMentionMenu
          suggestions={suggestions}
          activeIndex={navigation.activeIndex}
          onActiveIndexChange={navigation.setActiveIndex}
          onSelect={() => {}}
        />
      );
    }

    await act(async () => root.render(<Harness />));
    const activeId = () => container.querySelector('[role="option"][aria-selected="true"]')?.id ?? "";
    const press = async (key: string): Promise<boolean> => {
      let handled = false;
      await act(async () => {
        handled = onKeyDown(key);
      });
      return handled;
    };
    expect(await press("ArrowRight")).toBe(true);
    // Opened on the default model, not on the first row of the new list.
    expect(activeId()).toBe("composer-mention-listbox-agent-codex-model-gpt-6.1-terra");
    // Back on the open agent, Right moves onto its default model again.
    await act(async () => {
      container
        .querySelector<HTMLElement>('[id="composer-mention-listbox-agent-codex"]')
        ?.dispatchEvent(new window.Event("mousemove", { bubbles: true }));
    });
    expect(activeId()).toBe("composer-mention-listbox-agent-codex");
    expect(await press("ArrowRight")).toBe(true);
    expect(activeId()).toBe("composer-mention-listbox-agent-codex-model-gpt-6.1-terra");
    // A model row has nothing more to open: the key stays with the text caret.
    expect(await press("ArrowRight")).toBe(false);
    expect(await press("ArrowLeft")).toBe(true);
    expect(activeId()).toBe("composer-mention-listbox-agent-codex");
    // Nothing pending leaks into the next list: it starts on its first row.
    await act(async () => setQuery(""));
    expect(activeId()).toBe("composer-mention-listbox-agent-codex");
    await act(async () => root.unmount());
  });

  test("a list change to a row the new list lacks keeps the highlight instead of jumping to the top", async () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    let navigation: ReturnType<typeof useComposerMentionMenuNavigation<ComposerMentionSuggestion>> | null = null;
    let setRows: (rows: ComposerMentionSuggestion[]) => void = () => {};
    const pendingActiveKeyRef: { current: string | null } = { current: null };

    function Harness() {
      const [rows, setRowsState] = useState<ComposerMentionSuggestion[]>([...agents, project]);
      setRows = setRowsState;
      navigation = useComposerMentionMenuNavigation(rows, () => {}, { pendingActiveKeyRef });
      return null;
    }

    await act(async () => root.render(<Harness />));
    await act(async () => navigation?.setActiveIndex(1));
    pendingActiveKeyRef.current = "agent-codex-model-missing";
    await act(async () => setRows([...agents, person, project]));
    expect(navigation?.activeIndex).toBe(1);
    expect(pendingActiveKeyRef.current).toBeNull();
    await act(async () => root.unmount());
  });
  test("a keystroke that rebuilds the list commits once, and a moved highlight still resets", async () => {
    // Typing after "@" rebuilds this list on every keystroke. An unconditional
    // reset queued a second render per keystroke; a burst of queued keystrokes on
    // a busy page stacked those into "Maximum update depth exceeded".
    const { document, window } = parseHTML('<div id="root"></div>');
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    let commits = 0;
    let type: ((text: string) => void) | null = null;
    let setActive: ((index: number) => void) | null = null;
    let active = -1;

    function Composer() {
      const [text, setText] = useState("@");
      type = setText;
      const suggestions = useMemo(() => (text ? [...agents] : []), [text]);
      const navigation = useComposerMentionMenuNavigation(suggestions, () => {});
      setActive = navigation.setActiveIndex;
      active = navigation.activeIndex;
      return <span>{text}</span>;
    }

    await act(async () =>
      root.render(
        <Profiler id="composer" onRender={() => commits++}>
          <Composer />
        </Profiler>,
      ),
    );
    commits = 0;
    await act(async () => type?.("@c"));
    expect(commits).toBe(1);

    await act(async () => setActive?.(1));
    await act(async () => type?.("@co"));
    expect(active).toBe(0);
    await act(async () => root.unmount());
  });
});
