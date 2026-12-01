import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// Keep the globals this file replaces and put them back afterwards, so a
// neighbour that branches on `window` sees the run's own values.
const GLOBAL_NAMES = ["window", "document", "HTMLElement"] as const;
const originalGlobals = GLOBAL_NAMES.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { useDraftOwner } = await import("../use-draft-owner");

interface Draft {
  text: string;
}

let root: Root | null = null;
let applied: Draft[] = [];

function Harness({ owner }: { owner: string | null }) {
  useDraftOwner<Draft>(
    owner,
    // The composer's own read: the draft the account that is signed in now owns.
    () => ({ text: `the draft of ${owner}` }),
    (draft) => {
      applied.push(draft);
    },
  );
  return null;
}

async function mount(owner: string | null): Promise<(next: string | null) => Promise<void>> {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  root = createRoot(container);
  await act(async () => root?.render(<Harness owner={owner} />));
  return async (next) => act(async () => root?.render(<Harness owner={next} />));
}

describe("useDraftOwner", () => {
  beforeEach(() => {
    applied = [];
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  afterAll(() => {
    for (const [name, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  // The hook is the shared owner of the cross-account reset, so the composer
  // that uses it must be able to import it by name.
  test("the shared hook is importable from the composer folder", () => {
    expect(typeof useDraftOwner).toBe("function");
  });

  test("a composer that mounts does not reset anything: it already shows its own draft", async () => {
    await mount("admin-id");
    expect(applied).toEqual([]);
  });

  // The account behind a tab can change while the composer stays mounted:
  // another tab can start an impersonation and this tab adopts it without a
  // navigation. The draft on screen then belongs to the account that left.
  test("the account behind the tab changes and the new account's own draft is put on screen", async () => {
    const switchTo = await mount("admin-id");
    await switchTo("client-id");
    expect(applied).toEqual([{ text: "the draft of client-id" }]);
  });

  test("a render that leaves the account alone does not reset the draft again", async () => {
    const switchTo = await mount("admin-id");
    await switchTo("client-id");
    await switchTo("client-id");
    expect(applied).toEqual([{ text: "the draft of client-id" }]);
  });

  // The switch-back replaces the account behind the tab in two steps: the
  // client's identity is retired first, and the admin's comes back after the
  // server has answered. Between the two there is no account at all.
  test("the account behind the tab is gone and comes back, and each change resets the draft", async () => {
    const switchTo = await mount("admin-id");
    await switchTo("client-id");
    await switchTo(null);
    await switchTo("admin-id");
    expect(applied).toEqual([
      { text: "the draft of client-id" },
      { text: "the draft of null" },
      { text: "the draft of admin-id" },
    ]);
  });
});
