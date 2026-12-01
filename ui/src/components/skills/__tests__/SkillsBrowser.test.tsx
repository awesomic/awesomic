import { describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as routerComponents from "react-router-dom";
import type { Skill } from "../../../api/skills";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

mock.module("@/components/ui/cn", () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(" "),
}));

mock.module("react-router-dom", () => ({
  ...routerComponents,
  Link: ({ to, children }: { to: string; children?: React.ReactNode }) => <a href={to}>{children}</a>,
}));

mock.module("@/components/connect/ConnectDialog", () => ({
  SkillConnectDialog: ({ trigger }: { trigger?: React.ReactNode }) => <>{trigger}</>,
}));

const skillsStubMod = await import("../../../lib/skills-stub");
mock.module("@/lib/skills-stub", () => skillsStubMod);

const miraMod = await import("../../ui");
mock.module("@/components/ui", () => ({
  ...miraMod,
  Select: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span />,
}));

const { SkillsBrowser } = await import("../SkillsBrowser");

function makeSkill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "artifact-planning",
    name: "Artifact Planning",
    description: "Choose artifact shape.",
    longDescription: "Use this skill to plan generated artifacts.",
    category: "Project Ops",
    tags: ["artifacts"],
    sourceKind: "system",
    sourceUrl: "https://example.com/skill",
    scopeLabel: "Global",
    verified: true,
    likesCount: 3,
    installsCount: 1,
    runsCount: 7,
    activeUsersCount: 2,
    installed: false,
    likedByMe: false,
    createdBy: null,
    status: "active",
    validationStatus: "system",
    riskLevel: "low",
    sourceCommitSha: null,
    files: [],
    createdAt: "2026-05-26T10:00:00Z",
    updatedAt: "2026-05-26T10:00:00Z",
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    getComputedStyle: () => ({}) as CSSStyleDeclaration,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

const noop = () => undefined;

function renderBrowser(root: Root, skills: readonly Skill[], onToggleLike: (skill: Skill) => void = noop) {
  return act(async () => {
    root.render(
      <SkillsBrowser
        skills={skills}
        loading={false}
        error={null}
        taskId={null}
        projectId={null}
        fromPath={null}
        likeBusyId={null}
        onToggleLike={onToggleLike}
        onChanged={noop}
      />,
    );
  });
}

describe("SkillsBrowser", () => {
  test("renders a card for each skill", async () => {
    const { root, container } = setupDom();

    await renderBrowser(root, [
      makeSkill({ slug: "artifact-planning", name: "Artifact Planning" }),
      makeSkill({ slug: "launch-qa", name: "Launch QA", description: "Review before launch." }),
    ]);

    expect(container.textContent).toContain("Artifact Planning");
    expect(container.textContent).toContain("Launch QA");
    expect(container.querySelectorAll("[data-skill-slug]")).toHaveLength(2);

    await act(async () => {
      root.unmount();
    });
  });

  test("shows the empty state when there are no skills", async () => {
    const { root, container } = setupDom();

    await renderBrowser(root, []);

    expect(container.textContent).toContain("No skills match");
    expect(container.querySelectorAll("[data-skill-slug]")).toHaveLength(0);
    expect(container.querySelector('a[href="/docs/capabilities/skills"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test("labels the attach action by installed state and reports likes", async () => {
    const { root, container, window } = setupDom();
    const liked: Skill[] = [];

    await renderBrowser(
      root,
      [
        makeSkill({ slug: "artifact-planning", name: "Artifact Planning", installed: false }),
        makeSkill({ slug: "launch-qa", name: "Launch QA", installed: true }),
      ],
      (skill) => liked.push(skill),
    );

    expect(container.textContent).toContain("Add");
    expect(container.textContent).toContain("Manage");

    const likeButton = Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === "Like Artifact Planning",
    );
    if (!(likeButton instanceof window.HTMLButtonElement)) throw new Error("missing like button");

    await act(async () => {
      likeButton.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(liked).toHaveLength(1);
    expect(liked[0]?.slug).toBe("artifact-planning");

    await act(async () => {
      root.unmount();
    });
  });
});
