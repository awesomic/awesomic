import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { toast } from "sonner";
import {
  buttonByText,
  flush,
  inputByLabel,
  setupKeychainDom,
  submitForm,
  toggleByText,
  typeInto,
} from "./keychain-test-dom";

const toastSuccess = spyOn(toast, "success").mockImplementation(() => "");
const { useAuthStore } = await import("../../../stores/auth-store");
const { KeychainSection } = await import("../KeychainSection");
const { KEYCHAIN_COPY, KEYCHAIN_SCOPE_SUBTITLES } = await import("../keychain-scopes");

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const TEAM_ID = "33333333-3333-4333-8333-333333333333";
const SCOPE_IDS = { project: PROJECT_ID, user: USER_ID, team: TEAM_ID } as const;
type Scope = keyof typeof SCOPE_IDS;

function wireEntry(scope: Scope, name: string, sealed: boolean) {
  return {
    id: `${scope}-${name}`,
    scope_type: scope,
    scope_id: SCOPE_IDS[scope],
    name,
    masked_tail: "4f2a",
    description: null,
    sealed,
    sealed_host: sealed ? "api.stripe.com" : null,
    sealed_header: sealed ? "authorization" : null,
    updated_by: USER_ID,
    updated_by_name: "Ann",
    created_at: "2026-10-01T00:00:00.000Z",
    updated_at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  };
}

let stored: Record<Scope, ReturnType<typeof wireEntry>[]> = { project: [], user: [], team: [] };
let putGate: Promise<void> = Promise.resolve();
let putStatus = 200;
const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), "http://studio.test");
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  if ((init?.method ?? "GET") === "PUT") {
    await putGate;
    const [, , scope, , name] = url.pathname.split("/").slice(-5);
    const body = JSON.parse(String(init?.body));
    return putStatus === 200
      ? json({ entry: wireEntry(scope as Scope, name ?? "", body.sealed === true) })
      : json({ code: "unexpected" }, putStatus);
  }
  const scope = url.searchParams.get("scope_type") as Scope;
  expect(url.searchParams.get("scope_id")).toBe(SCOPE_IDS[scope]);
  return json({ entries: stored[scope] });
}) as unknown as typeof fetch;

let root: Root | null = null;

async function renderSection(
  options: { projectId?: string; canEditProject?: boolean; teamRole?: "owner" | "member"; url?: string } = {},
) {
  const dom = setupKeychainDom();
  root = dom.root;
  useAuthStore.setState({
    user: {
      id: USER_ID,
      email: "ann@example.com",
      name: "Ann",
      role: "user",
      avatarUrl: null,
      teamId: TEAM_ID,
      teamName: "Team",
      teamRole: options.teamRole ?? "member",
    },
  } as unknown as Parameters<typeof useAuthStore.setState>[0]);
  act(() => {
    root?.render(
      <MemoryRouter initialEntries={[options.url ?? "/settings/keychain"]}>
        <KeychainSection projectId={options.projectId} canEditProject={options.canEditProject} />
      </MemoryRouter>,
    );
  });
  await flush();
  await flush();
  return dom.body;
}

function rowNames(body: HTMLElement): string[] {
  return [...body.querySelectorAll("[data-keychain-name]")].map((row) => row.getAttribute("data-keychain-name") ?? "");
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  stored = { project: [], user: [], team: [] };
  putGate = Promise.resolve();
  putStatus = 200;
  toastSuccess.mockClear();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  toastSuccess.mockRestore();
});

describe("KeychainSection", () => {
  test("project settings offer three scopes; account settings offer Just me and Team", async () => {
    let body = await renderSection({ projectId: PROJECT_ID, canEditProject: true });
    expect([...body.querySelectorAll('[data-slot="toggle-group-item"]')].map((item) => item.textContent)).toEqual([
      "This project",
      "Just me",
      "Team",
    ]);
    expect(body.textContent).toContain(KEYCHAIN_SCOPE_SUBTITLES.project);
    expect(body.textContent).toContain(KEYCHAIN_COPY.empty);
    expect(body.textContent).toContain(KEYCHAIN_COPY.footer);
    // The page title or the tab already says "Keychain"; the section adds no second heading.
    expect(body.querySelector("h1, h2, h3")).toBeNull();
    act(() => toggleByText(body, "Just me").click());
    expect(body.textContent).toContain(KEYCHAIN_SCOPE_SUBTITLES.user);

    act(() => root?.unmount());
    body = await renderSection();
    expect([...body.querySelectorAll('[data-slot="toggle-group-item"]')].map((item) => item.textContent)).toEqual([
      "Just me",
      "Team",
    ]);
  });

  test("team keys are read-only for members", async () => {
    stored.team = [wireEntry("team", "OPENAI_KEY", false)];
    const body = await renderSection();
    act(() => toggleByText(body, "Team").click());
    expect(body.textContent).toContain(KEYCHAIN_COPY.teamReadOnly);
    expect(rowNames(body)).toEqual(["OPENAI_KEY"]);
    expect(body.querySelector('[aria-label="Actions for OPENAI_KEY"]')).toBeNull();
    expect([...body.querySelectorAll("button")].some((button) => button.textContent?.includes("Add key"))).toBe(false);
  });

  test("a row says when a lower scope's copy of the same name is not used", async () => {
    stored.project = [wireEntry("project", "STRIPE_KEY", true)];
    stored.team = [wireEntry("team", "STRIPE_KEY", false)];
    const body = await renderSection({ projectId: PROJECT_ID, canEditProject: true });
    expect(body.querySelector("[data-keychain-shadowed]")?.textContent).toBe("Also set in Team — not used here");
    expect(body.textContent).toContain("Updated by Ann · 2d ago");
    expect(body.textContent).toContain("•••• 4f2a");
  });

  test("the lock mark keeps its words for screen readers when phones show only the icon", async () => {
    stored.user = [wireEntry("user", "OPENAI_KEY", false)];
    const body = await renderSection();
    const mark = body.querySelector("[data-keychain-mark]");
    expect(mark?.querySelector("svg")).not.toBeNull();
    expect(mark?.querySelector(".sr-only")?.textContent).toBe(KEYCHAIN_COPY.readableMark);
    expect(body.textContent).toContain(KEYCHAIN_COPY.readableHint);
  });

  test("a saved key appears before the server answers and disappears if the save fails", async () => {
    let release = () => {};
    putGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    putStatus = 500;
    const body = await renderSection();
    act(() => buttonByText(body, "Add key").click());
    await flush();
    typeInto(inputByLabel(body, "Value"), "plain-FAKE-value-0000");
    typeInto(inputByLabel(body, "Name"), "MY_SERVICE_KEY");
    await submitForm(body);
    expect(rowNames(body)).toEqual(["MY_SERVICE_KEY"]);

    release();
    await flush();
    await flush();
    expect(rowNames(body)).toEqual([]);
    expect(body.textContent).toContain("Couldn't save this key. Try again.");
  });

  test("the agent's missing-key link opens the sheet with the name filled", async () => {
    const body = await renderSection({
      projectId: PROJECT_ID,
      canEditProject: true,
      url: `/projects/${PROJECT_ID}/settings?tab=keychain&add=STRIPE_KEY`,
    });
    expect(inputByLabel(body, "Name").value).toBe("STRIPE_KEY");
    expect(toggleByText(body, "This project").getAttribute("data-state")).toBe("on");
  });

  test("the missing-key link waits for project permissions, then starts an editor on This project", async () => {
    const url = `/projects/${PROJECT_ID}/settings?tab=keychain&add=FIGMA_TOKEN`;
    const body = await renderSection({ projectId: PROJECT_ID, url });
    expect(body.querySelector('[role="dialog"]')).toBeNull();

    act(() => {
      root?.render(
        <MemoryRouter initialEntries={[url]}>
          <KeychainSection projectId={PROJECT_ID} canEditProject />
        </MemoryRouter>,
      );
    });
    await flush();
    expect(inputByLabel(body, "Name").value).toBe("FIGMA_TOKEN");
    expect(toggleByText(body, "This project").getAttribute("data-state")).toBe("on");
  });
});
