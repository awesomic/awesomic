import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

const requestedProjects: Array<string | null | undefined> = [];
const COVER = "/skills/33333333-3333-4333-8333-333333333333/cover/77777777-7777-4777-8777-777777777777.webp";
const queuedAttachments: Array<{ meta: { connected?: boolean }; preview: { kind: string; url: string | null } }> = [];
let useSkill: (() => void) | null = null;
mock.module("@/hooks/useSkills", () => ({
  useSkills: ({ kind, projectId }: { kind: "skill" | "prompt"; projectId?: string | null }) => {
    requestedProjects.push(projectId);
    return {
      skills:
        kind === "skill"
          ? [
              {
                id: "skill-1",
                name: "Brand kit",
                slug: "brand-kit",
                description: "Brand guidance",
                category: "Design",
                kind: "skill",
                visibility: "public",
                ownerTeamId: null,
                installed: projectId === "project-with-binding",
                files: [],
                coverUrl: COVER,
                coverPosterUrl: null,
              },
            ]
          : [],
      loading: false,
      error: null,
    };
  },
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: (state: { user: null }) => unknown) => select({ user: null }),
}));
mock.module("@/stores/project-store", () => ({
  useProjectStore: (select: (state: { activeProjectId: string }) => unknown) =>
    select({ activeProjectId: "current-project" }),
}));
mock.module("@/components/skills/CreateSkillDialog", () => ({ CreateSkillDialog: () => null }));
mock.module("../ExploreRow", () => ({
  ExploreRow: ({ title, media, onUse }: { title: string; media: ReactNode; onUse: () => void }) => {
    useSkill = onUse;
    return (
      <li>
        {title}
        {media}
      </li>
    );
  },
}));
mock.module("../ExploreEmpty", () => ({ ExploreEmpty: () => <div /> }));
mock.module("@/lib/explore-cards", () => ({
  queueExploreAttachment: (attachment: (typeof queuedAttachments)[number]) => queuedAttachments.push(attachment),
}));
mock.module("@/components/ui", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children, ...props }: { children: ReactNode; className?: string; "aria-label"?: string }) => (
    <button {...props}>{children}</button>
  ),
  SelectValue: () => <span>Popular</span>,
  Skeleton: () => <div />,
}));

const { ExploreSkills } = await import("../ExploreSkills");

describe("ExploreSkills", () => {
  test("keeps category chips in one horizontally scrolling mobile rail", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/explore?type=skills"]}>
        <ExploreSkills />
      </MemoryRouter>,
    );
    const document = parseHTML(`<!doctype html><html><body>${html}</body></html>`).document;
    const rail = document.querySelector("[data-testid='explore-skill-categories']");
    const classes = rail?.getAttribute("class")?.split(/\s+/) ?? [];
    expect(classes).toEqual(expect.arrayContaining(["flex-nowrap", "overflow-x-auto"]));
    expect(classes).not.toContain("flex-wrap");
    expect(requestedProjects).toEqual(["current-project", "current-project"]);
    useSkill?.();
    expect(queuedAttachments[0]?.meta.connected).toBe(false);
  });

  test("shows a skill's cover in its row and carries it into the message attachment", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/explore?type=skills"]}>
        <ExploreSkills />
      </MemoryRouter>,
    );
    expect(html).toContain(`src="/api${COVER}"`);
    useSkill?.();
    expect(queuedAttachments.at(-1)?.preview).toEqual({ kind: "image", url: COVER, poster: null });
  });
});

afterAll(() => mock.restore());
