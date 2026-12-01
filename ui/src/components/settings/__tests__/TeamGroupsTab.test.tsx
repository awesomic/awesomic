import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

installStoragePolyfills();

const { TeamGroupsTab } = await import("../TeamGroupsTab");
const { viewerScopeLabel } = await import("../team-group-ui");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CANDIDATES = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Candidates",
  viewer_scope: "own",
  join_code: null as string | null,
  new_member_budget_usd: 30,
  codex_route: "standard",
  member_count: 2,
};

let groups: (typeof CANDIDATES)[] = [];
const calls: { method: string; path: string }[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = new URL(String(input), "http://test").pathname.replace(/^\/api/, "");
  const method = init?.method ?? "GET";
  calls.push({ method, path });
  const json = (data: unknown) =>
    new Response(JSON.stringify(data), { status: 200, headers: { "Content-Type": "application/json" } });
  if (method === "GET" && path === "/teams/groups") return json({ groups });
  if (method === "POST" && path.endsWith("/join-code"))
    return json({ join_code: "33333333-3333-4333-8333-333333333333" });
  throw new Error(`unexpected ${method} ${path}`);
}) as unknown as typeof fetch;

let root: Root | null = null;
let container: HTMLElement;

async function render() {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(window, "location", { value: { origin: "http://localhost" }, configurable: true });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
  });
  container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => root?.render(<TeamGroupsTab />));
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    b.textContent?.trim().endsWith(label),
  );
  if (!found) throw new Error(`missing button "${label}"`);
  return found;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  calls.length = 0;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
});

describe("TeamGroupsTab", () => {
  test("an empty team offers its first group", async () => {
    groups = [];
    await render();
    expect(container.textContent).toContain("No groups yet");
    expect(button("New group")).toBeDefined();
  });

  test("a group shows what its members see, how many there are, its budget, and makes a signup link", async () => {
    groups = [{ ...CANDIDATES }];
    await render();
    expect(container.textContent).toContain("Candidates");
    expect(container.textContent).toContain(`Sees: ${viewerScopeLabel("own")} · 2 members · starts with $30.00`);
    await act(async () => button("Create signup link").click());
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));
    expect(calls.at(-1)).toEqual({ method: "POST", path: `/teams/groups/${CANDIDATES.id}/join-code` });
    const link = container.querySelector<HTMLInputElement>('input[aria-label="Signup link for Candidates"]');
    expect(link?.value).toEndWith("/join/33333333-3333-4333-8333-333333333333");
  });
});
