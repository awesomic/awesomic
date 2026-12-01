import { afterEach, describe, expect, it, mock } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setupLinkedomDocument } from "../../../__tests__/linkedom-dom";
import type { Skill } from "../../../api/skills";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();
const { SkillCoverEditor } = await import("../skill-cover-field");

const SKILL_ID = "33333333-3333-4333-8333-333333333333";
const COVER = `/skills/${SKILL_ID}/cover/77777777-7777-4777-8777-777777777777.webp`;

const WIRE_SKILL = {
  id: SKILL_ID,
  slug: "launch-qa",
  name: "Launch QA",
  description: "Launch rules",
  kind: "skill",
  long_description: null,
  owner_team_id: null,
  created_by: "22222222-2222-4222-8222-222222222222",
  visibility: "private",
  category: "Custom",
  tags: [],
  source_kind: "manual",
  source_url: null,
  source_repo: null,
  source_path: null,
  license: null,
  status: "active",
  latest_version_id: null,
  latest_version_label: null,
  validation_status: "team",
  risk_level: "low",
  file_count: 1,
  size_bytes: 10,
  source_commit_sha: null,
  likes_count: 0,
  installs_count: 0,
  runs_count: 0,
  active_users_30d: 0,
  last_used_at: null,
  liked_by_me: false,
  installed: false,
  created_at: "2026-10-17T10:00:00Z",
  updated_at: "2026-10-17T10:00:00Z",
};

function skill(coverUrl: string | null): Skill {
  return { id: SKILL_ID, slug: "launch-qa", name: "Launch QA", coverUrl, coverPosterUrl: null } as Skill;
}

function serve(body: Record<string, unknown>) {
  const calls: string[] = [];
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => Promise.resolve({ skill: { ...WIRE_SKILL, ...body } }),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return calls;
}

let root: Root | null = null;
let testWindow: Window & typeof globalThis;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

async function render(current: Skill, onChange: (skill: Skill) => void) {
  const { document, window, container } = setupLinkedomDocument();
  testWindow = window;
  root = createRoot(container);
  await act(async () => root?.render(<SkillCoverEditor skill={current} onChange={onChange} />));
  return document;
}

async function settle() {
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

describe("SkillCoverEditor", () => {
  it("uploads a picked cover at once and hands back the saved skill", async () => {
    const calls = serve({ cover_url: COVER, cover_poster_url: null });
    const onChange = mock();
    const document = await render(skill(null), onChange);
    expect(document.body.textContent).not.toContain("Remove cover");

    const input = document.querySelector<HTMLInputElement>("input[type='file']");
    if (!input) throw new Error("missing cover input");
    await act(async () => {
      Object.defineProperty(input, "files", {
        configurable: true,
        value: [new File([new Uint8Array([1])], "cover.png", { type: "image/png" })],
      });
      input.dispatchEvent(new testWindow.Event("change", { bubbles: true }));
    });
    await settle();

    expect(calls).toEqual([`PUT /api/skills/${SKILL_ID}/cover`]);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ id: SKILL_ID, coverUrl: COVER });
  });

  it("removes an existing cover", async () => {
    const calls = serve({ cover_url: null, cover_poster_url: null });
    const onChange = mock();
    const document = await render(skill(COVER), onChange);
    expect(document.querySelector("img")?.getAttribute("src")).toBe(`/api${COVER}`);

    const remove = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Remove cover");
    if (!remove) throw new Error("missing Remove cover");
    await act(async () => remove.click());
    await settle();

    expect(calls).toEqual([`DELETE /api/skills/${SKILL_ID}/cover`]);
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ id: SKILL_ID, coverUrl: null });
  });
});
