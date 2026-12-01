import { expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { Skill } from "../../../api/skills";

const filesError = new Error("Failed to load skill files");
const skill: Skill = {
  id: "92929292-0000-4000-8000-000000000001",
  slug: "brand-guidelines",
  name: "Brand guidelines",
  description: "Apply the project's brand voice and visual rules.",
  kind: "skill",
  longDescription: "Apply the project's brand voice and visual rules.",
  ownerTeamId: "11111111-1111-4111-8111-111111111111",
  visibility: "public",
  category: "Brand Kit",
  tags: ["brand"],
  sourceKind: "manual",
  sourceUrl: null,
  scopeLabel: "Public",
  verified: true,
  likesCount: 0,
  installsCount: 0,
  runsCount: 0,
  activeUsersCount: 0,
  installed: false,
  likedByMe: false,
  createdBy: "22222222-2222-4222-8222-222222222221",
  status: "active",
  validationStatus: "passed",
  riskLevel: "low",
  sourceCommitSha: null,
  files: [],
  createdAt: "2026-10-16T00:00:00.000Z",
  updatedAt: "2026-10-16T00:00:00.000Z",
  latestVersionId: "93939393-0000-4000-8000-000000000001",
};

const getSkill = mock(async () => skill);

mock.module("@/hooks/useSkills", () => ({
  useSkill: () => ({ skill: null, loading: false, notFound: false, error: filesError }),
}));

const realSkillsApi = await import("../../../api/skills");
mock.module("@/api/skills", () => ({ ...realSkillsApi, getSkill }));

mock.module("@/components/connect/ConnectDialog", () => ({
  SkillConnectDialog: ({ trigger }: { trigger: React.ReactNode }) => <>{trigger}</>,
}));

mock.module("@/stores/auth-store", () => ({
  useAuthStore: (selector: (state: { user: null }) => unknown) => selector({ user: null }),
}));

const { SkillDetailView } = await import("../SkillDetailView");

test("keeps skill metadata visible when its files request fails", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <MemoryRouter>
        <SkillDetailView slug="brand-guidelines" projectId={null} taskId={null} taskName={null} backFrom={null} />
      </MemoryRouter>,
    );
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(getSkill).toHaveBeenCalledWith("brand-guidelines", { taskId: null, projectId: null });
  expect(container.textContent).toContain("Brand guidelines");
  expect(container.textContent).toContain("Files unavailable");
  expect(container.textContent).not.toContain("Could not load this skill");
  expect(container.querySelector("[aria-label='File view mode']")?.closest(".hidden")).not.toBeNull();

  await act(async () => root.unmount());
});
