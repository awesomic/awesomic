import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type KeyboardEvent, Profiler, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { Skill } from "../../../api/skills";
import type { ComposerApp } from "../AppChip";
import { SkillSlashMenu, type SlashMenuItem, useSkillSlashMenuNavigation } from "../SkillSlashMenu";

function skillStub(overrides: Partial<Skill> & Pick<Skill, "id" | "slug" | "name">): Skill {
  return {
    description: `${overrides.name} handbook`,
    longDescription: `${overrides.name} handbook`,
    ownerTeamId: null,
    visibility: "team",
    category: "Project Ops",
    tags: [],
    sourceKind: "system",
    sourceUrl: null,
    scopeLabel: "Team",
    verified: true,
    likesCount: 0,
    installsCount: 1,
    runsCount: 0,
    activeUsersCount: 0,
    installed: true,
    likedByMe: false,
    createdBy: null,
    status: "active",
    validationStatus: "system",
    riskLevel: "low",
    sourceCommitSha: null,
    files: [],
    createdAt: "2026-08-20T00:00:00Z",
    updatedAt: "2026-08-20T00:00:00Z",
    ...overrides,
  };
}

const brand = skillStub({
  id: "skill-brand",
  slug: "brand-consistency",
  name: "Brand consistency",
});
const ship = skillStub({
  id: "skill-ship",
  slug: "ship-loop",
  name: "Ship loop",
});

function appStub(
  overrides: Partial<ComposerApp> & Pick<ComposerApp, "installationId" | "slug" | "displayName">,
): ComposerApp {
  return { scopeType: "project", ...overrides };
}

const linear = appStub({ installationId: "inst-linear", slug: "linear", displayName: "Linear" });
const stripe = appStub({
  installationId: "inst-stripe",
  slug: "stripe",
  displayName: "Stripe",
  scopeType: "user",
});

const skillItem = (skill: Skill): SlashMenuItem => ({ kind: "skill", skill });
const appItem = (app: ComposerApp): SlashMenuItem => ({ kind: "app", app });

describe("SkillSlashMenu", () => {
  test("renders a project-skills listbox with one option per suggestion", () => {
    const html = renderToString(
      <SkillSlashMenu
        items={[skillItem(brand), skillItem(ship)]}
        activeIndex={0}
        onActiveIndexChange={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain('role="listbox"');
    expect(html).toContain('aria-label="Project skills and apps"');
    expect(html).toContain("skill-slash-listbox-skill-skill-brand");
    expect(html).toContain("skill-slash-listbox-skill-skill-ship");
    expect(html).toContain('role="option"');
    expect(html).toContain('aria-selected="true"');
    expect(html).toContain("/brand-consistency");
    expect(html).toContain("/ship-loop");
  });

  test("uses full-width mobile classes and a fixed desktop width", () => {
    const html = renderToString(
      <SkillSlashMenu items={[skillItem(brand)]} activeIndex={0} onActiveIndexChange={() => {}} onSelect={() => {}} />,
    );

    expect(html).toContain("right-2");
    expect(html).toContain("left-2");
    expect(html).toContain("w-auto");
    expect(html).toContain("sm:right-auto");
    expect(html).toContain("sm:w-80");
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
    const suggestions = [skillItem(brand), skillItem(ship)];

    function Harness() {
      const [selected, setSelected] = useState("");
      const navigation = useSkillSlashMenuNavigation(suggestions, (item) =>
        setSelected(item.kind === "skill" ? item.skill.slug : item.app.slug),
      );
      return (
        <>
          <button
            type="button"
            data-testid="editor"
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              if (navigation.onKeyDown(event.key, event.shiftKey)) event.preventDefault();
            }}
          >
            Editor
          </button>
          <span data-testid="selected">{selected}</span>
          <SkillSlashMenu
            items={suggestions}
            activeIndex={navigation.activeIndex}
            onActiveIndexChange={navigation.setActiveIndex}
            onSelect={(item) => setSelected(item.kind === "skill" ? item.skill.slug : item.app.slug)}
          />
        </>
      );
    }

    await act(async () => root.render(<Harness />));
    const editor = container.querySelector<HTMLElement>('[data-testid="editor"]');
    if (!editor) throw new Error("missing editor");
    const dispatchKey = (key: string, shiftKey = false): void => {
      const event = new window.Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "key", { value: key });
      Object.defineProperty(event, "shiftKey", { value: shiftKey });
      editor.dispatchEvent(event);
    };
    await act(async () => {
      dispatchKey("ArrowDown");
    });
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("/ship-loop");
    await act(async () => {
      dispatchKey("Enter");
    });
    expect(container.querySelector('[data-testid="selected"]')?.textContent).toBe("ship-loop");
    await act(async () => {
      dispatchKey("ArrowUp");
    });
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(
      "/brand-consistency",
    );
    await act(async () => {
      dispatchKey("Tab");
    });
    expect(container.querySelector('[data-testid="selected"]')?.textContent).toBe("brand-consistency");
    await act(async () => root.unmount());
  });

  test("Shift+Tab does not select a skill or preventDefault", async () => {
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
    const suggestions = [skillItem(brand), skillItem(ship)];

    function Harness() {
      const [selected, setSelected] = useState("");
      const navigation = useSkillSlashMenuNavigation(suggestions, (item) =>
        setSelected(item.kind === "skill" ? item.skill.slug : item.app.slug),
      );
      return (
        <>
          <button
            type="button"
            data-testid="editor"
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              if (navigation.onKeyDown(event.key, event.shiftKey)) event.preventDefault();
            }}
          >
            Editor
          </button>
          <span data-testid="selected">{selected}</span>
          <SkillSlashMenu
            items={suggestions}
            activeIndex={navigation.activeIndex}
            onActiveIndexChange={navigation.setActiveIndex}
            onSelect={(item) => setSelected(item.kind === "skill" ? item.skill.slug : item.app.slug)}
          />
        </>
      );
    }

    await act(async () => root.render(<Harness />));
    const editor = container.querySelector<HTMLElement>('[data-testid="editor"]');
    if (!editor) throw new Error("missing editor");
    let defaultPrevented = true;
    await act(async () => {
      const event = new window.Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "key", { value: "Tab" });
      Object.defineProperty(event, "shiftKey", { value: true });
      editor.dispatchEvent(event);
      defaultPrevented = event.defaultPrevented;
    });
    expect(defaultPrevented).toBe(false);
    expect(container.querySelector('[data-testid="selected"]')?.textContent).toBe("");
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain(
      "/brand-consistency",
    );
    await act(async () => root.unmount());
  });

  test("pointer hover marks the option selected without submitting", async () => {
    const { document, window } = parseHTML('<div id="root"></div>');
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      MouseEvent: window.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const root = createRoot(container);
    let selected = "";

    function Harness() {
      const [activeIndex, setActiveIndex] = useState(0);
      return (
        <SkillSlashMenu
          items={[skillItem(brand), skillItem(ship)]}
          activeIndex={activeIndex}
          onActiveIndexChange={setActiveIndex}
          onSelect={(item) => {
            selected = item.kind === "skill" ? item.skill.slug : item.app.slug;
          }}
        />
      );
    }

    await act(async () => root.render(<Harness />));
    const options = container.querySelectorAll('[role="option"]');
    const second = options[1];
    if (!second) throw new Error("missing second option");
    await act(async () => {
      second.dispatchEvent(new window.Event("mousemove", { bubbles: true }));
    });
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(selected).toBe("");
    await act(async () => {
      const event = new window.Event("mousedown", { bubbles: true, cancelable: true });
      second.dispatchEvent(event);
    });
    expect(selected).toBe("ship-loop");
    await act(async () => root.unmount());
  });
  test("groups skills and apps under their own headers with a scope tag", () => {
    const html = renderToString(
      <SkillSlashMenu
        items={[skillItem(brand), appItem(linear), appItem(stripe)]}
        activeIndex={0}
        onActiveIndexChange={() => {}}
        onSelect={() => {}}
      />,
    );

    expect(html).toContain('aria-label="Skills"');
    expect(html).toContain('aria-label="Apps"');
    expect(html).toContain("skill-slash-listbox-app-inst-linear");
    expect(html).toContain("Linear");
    expect(html).toContain("Project");
    expect(html).toContain("Just me");
  });

  test("hides a group with no rows", () => {
    const appsOnly = renderToString(
      <SkillSlashMenu items={[appItem(linear)]} activeIndex={0} onActiveIndexChange={() => {}} onSelect={() => {}} />,
    );

    expect(appsOnly).toContain('aria-label="Apps"');
    expect(appsOnly).not.toContain('aria-label="Skills"');
  });

  test("arrows walk skills and apps as one ring and Enter picks the app", async () => {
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
    const suggestions = [skillItem(brand), appItem(linear)];
    let picked: SlashMenuItem | null = null;

    function Harness() {
      const navigation = useSkillSlashMenuNavigation(suggestions, (item) => {
        picked = item;
      });
      return (
        <>
          <button
            type="button"
            data-testid="editor"
            onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
              if (navigation.onKeyDown(event.key, event.shiftKey)) event.preventDefault();
            }}
          >
            Editor
          </button>
          <SkillSlashMenu
            items={suggestions}
            activeIndex={navigation.activeIndex}
            onActiveIndexChange={navigation.setActiveIndex}
            onSelect={(item) => {
              picked = item;
            }}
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
      Object.defineProperty(event, "shiftKey", { value: false });
      editor.dispatchEvent(event);
    };
    await act(async () => {
      dispatchKey("ArrowDown");
    });
    expect(container.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("Linear");
    await act(async () => {
      dispatchKey("Enter");
    });
    expect(picked).toEqual(appItem(linear));
    await act(async () => root.unmount());
  });
  test("a keystroke that rebuilds the list commits once, and a moved highlight still resets", async () => {
    // The composer rebuilds this list on every keystroke. An unconditional reset
    // queued a second render per keystroke; a burst of queued keystrokes on a
    // busy page stacked those into "Maximum update depth exceeded".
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
      const [text, setText] = useState("/");
      type = setText;
      const items = useMemo(() => (text ? [skillItem(brand), skillItem(ship)] : []), [text]);
      const navigation = useSkillSlashMenuNavigation(items, () => {});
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
    await act(async () => type?.("/b"));
    expect(commits).toBe(1);

    await act(async () => setActive?.(1));
    await act(async () => type?.("/br"));
    expect(active).toBe(0);
    await act(async () => root.unmount());
  });
});
