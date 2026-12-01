import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

type Globals = Record<
  "document" | "window" | "HTMLElement" | "Element" | "Node" | "localStorage" | "sessionStorage",
  unknown
>;
const globals = globalThis as unknown as Globals & { IS_REACT_ACT_ENVIRONMENT?: boolean };
const saved = {
  document: globals.document,
  window: globals.window,
  HTMLElement: globals.HTMLElement,
  Element: globals.Element,
  Node: globals.Node,
  localStorage: globals.localStorage,
  sessionStorage: globals.sessionStorage,
};
installStoragePolyfills();
globals.IS_REACT_ACT_ENVIRONMENT = true;

const { useSiteHtmlFiles } = await import("../use-site-html-files");

const originalFetch = globalThis.fetch;
let root: Root | null = null;
let container: HTMLElement | null = null;
let seen: { ids: string[]; state: string } = { ids: [], state: "" };

/** Answers each files request when the test resolves it, so a stale response can arrive late. */
const pending: Array<{
  projectId: string;
  resolve: (body: unknown) => void;
  respond: (response: Response) => void;
  reject: (error: Error) => void;
}> = [];

function Probe({ projectId, siteId, enabled }: { projectId: string; siteId: string | null; enabled: boolean }) {
  const { files, state } = useSiteHtmlFiles(projectId, siteId, enabled);
  seen = { ids: files.map((file) => file.id), state };
  return null;
}

async function render(props: { projectId: string; siteId: string | null; enabled: boolean }) {
  await act(async () => root?.render(<Probe {...props} />));
}

async function answer(index: number, ids: string[]) {
  await act(async () => {
    pending[index]?.resolve({ files: ids.map((id) => ({ id, name: `${id}.html` })), next_cursor: null });
  });
}

beforeEach(() => {
  pending.length = 0;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = new URL(String(input), "http://studio.test");
    const projectId = url.pathname.split("/")[3] ?? "";
    return new Promise((resolve, reject) => {
      pending.push({ projectId, resolve: (body) => resolve(Response.json(body)), respond: resolve, reject });
    });
  }) as typeof fetch;
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
  });
  container = dom.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container = null;
  globalThis.fetch = originalFetch;
});

afterAll(() => {
  Object.assign(globalThis, saved);
});

test("loads nothing until the tab that needs the files is open", async () => {
  await render({ projectId: "p1", siteId: "s1", enabled: false });

  expect(pending).toHaveLength(0);
  expect(seen).toEqual({ ids: [], state: "idle" });
});

test("leaving the tab drops the list back to idle until the next load starts", async () => {
  await render({ projectId: "p1", siteId: "s1", enabled: true });
  await answer(0, ["a"]);
  await render({ projectId: "p1", siteId: "s1", enabled: false });

  expect(seen).toEqual({ ids: [], state: "idle" });
});

test("loads the HTML files once enabled and reports ready", async () => {
  await render({ projectId: "p1", siteId: "s1", enabled: true });
  expect(seen.state).toBe("loading");

  await answer(0, ["a", "b"]);

  expect(seen).toEqual({ ids: ["a", "b"], state: "ready" });
});

test("a site switch clears the list and ignores the earlier site's late answer", async () => {
  await render({ projectId: "p1", siteId: "s1", enabled: true });
  await answer(0, ["a"]);
  await render({ projectId: "p1", siteId: "s2", enabled: true });
  expect(seen).toEqual({ ids: [], state: "loading" });

  await render({ projectId: "p2", siteId: "s3", enabled: true });
  await answer(1, ["stale"]);
  expect(seen.ids).toEqual([]);

  await answer(2, ["fresh"]);
  expect(pending[2]?.projectId).toBe("p2");
  expect(seen).toEqual({ ids: ["fresh"], state: "ready" });
});

test("a refused load reports failed with no files", async () => {
  await render({ projectId: "p1", siteId: "s1", enabled: true });

  await act(async () => pending[0]?.respond(Response.json({ error: "forbidden" }, { status: 403 })));

  expect(seen).toEqual({ ids: [], state: "failed" });
});
