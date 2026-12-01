import { afterEach, beforeEach, describe, expect, it, mock, setDefaultTimeout } from "bun:test";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setupLinkedomDocument } from "../../../__tests__/linkedom-dom";
import { waitFor } from "../../../test-utils/__tests__/wait-for";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import * as uiComponents from "../../ui";

installStoragePolyfills();
setDefaultTimeout(15_000);

// A pass-through Dialog keeps the form in the test document instead of a Radix portal.
mock.module("@/components/ui", () => ({
  ...uiComponents,
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) => (open ? children : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  // Inline Select: Radix renders options only while open, in a portal.
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <div data-option={value}>{children}</div>
  ),
}));

const { CreateSkillDialog } = await import("../CreateSkillDialog");

const SKILL_ID = "33333333-3333-4333-8333-333333333333";
const COVER = `/skills/${SKILL_ID}/cover/77777777-7777-4777-8777-777777777777.webp`;
const realFetch = globalThis.fetch;

beforeEach(() => {
  expect(globalThis.fetch).toBe(realFetch);
});

function wireSkill(overrides: Record<string, unknown> = {}) {
  return {
    id: SKILL_ID,
    slug: "launch-brief",
    name: "Launch brief",
    description: "Write a launch brief",
    kind: "prompt",
    long_description: null,
    owner_team_id: "11111111-1111-4111-8111-111111111111",
    created_by: "22222222-2222-4222-8222-222222222222",
    visibility: "team",
    category: "Prompts",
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
    size_bytes: 20,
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
    cover_url: null,
    cover_poster_url: null,
    ...overrides,
  };
}

type Reply = { status: number; body: unknown };

function serve(replies: Record<string, Reply>) {
  const calls: string[] = [];
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${url}`;
    calls.push(key);
    const reply = replies[key] ?? { status: 404, body: { error: "not found" } };
    return Promise.resolve({
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      headers: new Headers(),
      json: () => Promise.resolve(reply.body),
      text: () => Promise.resolve(JSON.stringify(reply.body)),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return calls;
}

let testWindow: Window & typeof globalThis;

function setupDom() {
  const { document, window, container } = setupLinkedomDocument();
  testWindow = window;
  return { root: createRoot(container), document };
}

async function waitForDialog(done: () => boolean, label: string) {
  await waitFor(
    async () => {
      let complete = false;
      await act(async () => {
        complete = done();
      });
      return complete;
    },
    { label },
  );
}

function button(document: Document, text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!found) throw new Error(`missing ${text} button`);
  return found;
}

async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  // linkedom has no `oninput`, so React watches the focused field through its legacy
  // `attachEvent` polyfill and reads the change on keyup (same recipe as TeamBudgetPanel.test).
  // linkedom reports no default `type`, and React only tracks text-like inputs.
  Object.assign(element, { attachEvent() {}, detachEvent() {} });
  if (element.tagName === "INPUT" && !element.getAttribute("type")) element.setAttribute("type", "text");
  await act(async () => {
    element.dispatchEvent(new testWindow.Event("focusin", { bubbles: true }));
    let proto = Object.getPrototypeOf(element) as object | null;
    while (proto && !Object.getOwnPropertyDescriptor(proto, "value")?.set) proto = Object.getPrototypeOf(proto);
    if (proto) Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(element, value);
    element.dispatchEvent(new testWindow.Event("input", { bubbles: true }));
    element.dispatchEvent(new testWindow.Event("keyup", { bubbles: true }));
  });
}

async function pickCover(document: Document, file: File) {
  const input = document.querySelector<HTMLInputElement>("input[type='file']");
  if (!input) throw new Error("missing cover input");
  await act(async () => {
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    input.dispatchEvent(new testWindow.Event("change", { bubbles: true }));
  });
}

describe("CreateSkillDialog cover", () => {
  let root: Root | null = null;

  afterEach(() => {
    try {
      if (root) act(() => root?.unmount());
    } finally {
      root = null;
      globalThis.fetch = realFetch;
    }
  });

  async function renderDialog(onCreated: (skill: { id: string; coverUrl: string | null }) => void) {
    const dom = setupDom();
    root = dom.root;
    const onOpenChange = mock();
    await act(async () => {
      root?.render(<CreateSkillDialog kind="prompt" open onOpenChange={onOpenChange} onCreated={onCreated} />);
    });
    const name = dom.document.querySelector<HTMLInputElement>("input:not([type='file'])");
    const prompt = dom.document.querySelector<HTMLTextAreaElement>("textarea");
    if (!name || !prompt) throw new Error("missing form fields");
    await typeInto(name, "Launch brief");
    await typeInto(prompt, "Write a launch brief");
    return { ...dom, onOpenChange };
  }

  it("creates the skill, then uploads the picked cover before reporting it", async () => {
    const calls = serve({
      "POST /api/skills": { status: 201, body: { skill: wireSkill() } },
      [`PUT /api/skills/${SKILL_ID}/cover`]: { status: 200, body: { skill: wireSkill({ cover_url: COVER }) } },
    });
    const onCreated = mock();
    const dom = await renderDialog(onCreated);
    await pickCover(dom.document, new File([new Uint8Array([1])], "cover.png", { type: "image/png" }));

    await act(async () => button(dom.document, "Create prompt").click());
    await waitForDialog(() => calls.length === 2 && onCreated.mock.calls.length === 1, "skill created with cover");

    expect(calls).toEqual(["POST /api/skills", `PUT /api/skills/${SKILL_ID}/cover`]);
    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ id: SKILL_ID, coverUrl: COVER });
    expect(dom.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps the created skill and shows the upload error on the cover field", async () => {
    const calls = serve({
      "POST /api/skills": { status: 201, body: { skill: wireSkill() } },
      [`PUT /api/skills/${SKILL_ID}/cover`]: {
        status: 400,
        body: {
          error: "ValidationError",
          code: "VALIDATION_ERROR",
          message: "Uploaded media bytes do not match its declared type",
          statusCode: 400,
          fields: { content_type: "signature_mismatch" },
        },
      },
    });
    const onCreated = mock();
    const dom = await renderDialog(onCreated);
    await pickCover(dom.document, new File([new Uint8Array([1])], "cover.png", { type: "image/png" }));

    await act(async () => button(dom.document, "Create prompt").click());
    await waitForDialog(
      () => onCreated.mock.calls.length === 1 && dom.document.querySelector("[data-slot='field-error']") !== null,
      "cover upload error",
    );

    expect(onCreated).toHaveBeenCalledTimes(1);
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ id: SKILL_ID, coverUrl: null });
    expect(dom.onOpenChange).not.toHaveBeenCalledWith(false);
    expect(dom.document.querySelector("[data-slot='field-error']")?.textContent).toBe(
      "This file isn't a real image or video. Try a JPG, PNG, GIF, WebP, MP4, WebM, or MOV.",
    );

    // A retry uploads to the same skill instead of creating a second one.
    await act(async () => button(dom.document, "Retry cover").click());
    // While the upload runs the button reads "Saving…", so look it up without throwing.
    const retryIdle = () =>
      [...dom.document.querySelectorAll<HTMLButtonElement>("button")].some(
        (candidate) => candidate.textContent?.trim() === "Retry cover" && !candidate.disabled,
      );
    await waitForDialog(() => calls.length === 3 && retryIdle(), "cover retry");
    expect(calls).toEqual([
      "POST /api/skills",
      `PUT /api/skills/${SKILL_ID}/cover`,
      `PUT /api/skills/${SKILL_ID}/cover`,
    ]);
  });

  it("refuses a file outside the cover allowlist in the field, before anything is created", async () => {
    const calls = serve({ "POST /api/skills": { status: 201, body: { skill: wireSkill() } } });
    const onCreated = mock();
    const dom = await renderDialog(onCreated);
    const fieldError = () => dom.document.querySelector("[data-slot='field-error']")?.textContent;

    await pickCover(dom.document, new File(["<svg/>"], "cover.svg", { type: "image/svg+xml" }));
    expect(fieldError()).toBe("Choose a JPG, PNG, GIF, WebP, MP4, WebM, or MOV file.");
    expect(calls).toEqual([]);

    await act(async () => button(dom.document, "Create prompt").click());
    await waitForDialog(() => onCreated.mock.calls.length === 1, "skill created without cover");
    // The refused file is never attached, so the skill is created without a cover upload.
    expect(calls).toEqual(["POST /api/skills"]);
    expect(onCreated.mock.calls[0]?.[0]).toMatchObject({ id: SKILL_ID, coverUrl: null });
  });
});

describe("CreateSkillDialog visibility", () => {
  let root: Root | null = null;

  afterEach(() => {
    try {
      if (root) act(() => root?.unmount());
    } finally {
      root = null;
      globalThis.fetch = realFetch;
    }
  });

  async function options(kind: "skill" | "prompt") {
    const dom = setupDom();
    root = dom.root;
    await act(async () => {
      root?.render(<CreateSkillDialog kind={kind} open onOpenChange={() => {}} />);
    });
    return [...dom.document.querySelectorAll("[data-option]")].map((el) => el.getAttribute("data-option"));
  }

  it("offers a skill Private or Team, never Public", async () => {
    expect(await options("skill")).toEqual(["private", "team"]);
  });

  it("offers a prompt Team only", async () => {
    expect(await options("prompt")).toEqual(["team"]);
  });
});
