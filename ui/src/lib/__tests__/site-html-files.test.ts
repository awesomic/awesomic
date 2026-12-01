import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { mimeFromPath } from "../../../../worker-engine/src/agent/mime-detect.ts";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

const globals = globalThis as unknown as { localStorage?: Storage; sessionStorage?: Storage };
const originalStorage = { localStorage: globals.localStorage, sessionStorage: globals.sessionStorage };
installStoragePolyfills();
const { HTML_FILE_NAME_QUERY, listHtmlNamedFiles } = await import("../site-html-files");

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
afterAll(() => {
  globals.localStorage = originalStorage.localStorage;
  globals.sessionStorage = originalStorage.sessionStorage;
});

test("asks the server for HTML names only, on every page", async () => {
  const urls: URL[] = [];
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = new URL(String(input), "http://studio.test");
    urls.push(url);
    return Response.json(
      url.searchParams.get("cursor")
        ? { files: [{ id: "b", name: "b.html" }], next_cursor: null }
        : { files: [{ id: "a", name: "a.html" }], next_cursor: "c1" },
    );
  }) as unknown as typeof fetch;

  const files = await listHtmlNamedFiles("project-1");

  expect(files.map((file) => file.id)).toEqual(["a", "b"]);
  expect(urls.map((url) => url.pathname)).toEqual(["/api/projects/project-1/files", "/api/projects/project-1/files"]);
  expect(urls.map((url) => url.searchParams.get("q"))).toEqual([HTML_FILE_NAME_QUERY, HTML_FILE_NAME_QUERY]);
});

test("stops paging when the caller aborts", async () => {
  const controller = new AbortController();
  globalThis.fetch = mock(async () => {
    controller.abort();
    return Response.json({ files: [{ id: "a", name: "a.html" }], next_cursor: "c1" });
  }) as unknown as typeof fetch;

  await expect(listHtmlNamedFiles("project-1", controller.signal)).rejects.toThrow();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

test("every name the worker mime map (mimeFromPath) types as HTML passes the server name filter", () => {
  // The filter is name-based, so a text/html file the worker could produce
  // under another name would vanish from the pickers. Production held 0 such
  // rows of 17,001 text/html files on 2026-10-16.
  const names = ["index.html", "Page.HTML", "legacy.htm", "landing", "page.xhtml", "notes.txt", "x.html.txt"];
  for (const name of names) {
    if (mimeFromPath(name) === "text/html") expect(name.toLowerCase()).toContain(HTML_FILE_NAME_QUERY);
  }
  expect(names.filter((name) => mimeFromPath(name) === "text/html")).toEqual(["index.html", "Page.HTML", "legacy.htm"]);
});
