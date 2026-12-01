import { expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectLinkRef } from "../../../../lib/project-html-asset-ref";

const { window } = parseHTML("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { MarkdownDocument } = await import("../MarkdownDocument");

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

test("a re-render keeps the rendered link in place, so the press that re-renders the pane still opens it", async () => {
  const opened: ProjectLinkRef[] = [];
  const links = {
    resolve: (reference: string) => ({ path: reference, folder: false }),
    open: (target: ProjectLinkRef) => opened.push(target),
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<MarkdownDocument source="[Board](pipeline.md)" links={links} className="a" />));
  await settle();
  const link = host.querySelector("a[data-markdown-link-path]");
  expect(link?.getAttribute("data-markdown-link-path")).toBe("pipeline.md");

  // The host re-renders, as focusing the pane does on the press before the click.
  await act(async () => root.render(<MarkdownDocument source="[Board](pipeline.md)" links={links} className="b" />));
  expect(link?.isConnected).toBe(true);

  await act(async () => {
    link?.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
  });
  expect(opened).toEqual([{ path: "pipeline.md", folder: false }]);
  await act(async () => root.unmount());
});

test("Enter opens an in-app link, and a `#section` link scrolls to its heading without leaving the page", async () => {
  const opened: ProjectLinkRef[] = [];
  const scrolled: Array<string | null> = [];
  Object.assign(window.HTMLElement.prototype, {
    scrollIntoView(this: HTMLElement) {
      scrolled.push(this.getAttribute("data-markdown-anchor"));
    },
  });
  const links = {
    resolve: (reference: string) => ({ path: reference, folder: false }),
    open: (target: ProjectLinkRef) => opened.push(target),
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MarkdownDocument source={"[Journal](journal.md) [Map](#folder-map)\n\n## Folder map"} links={links} />,
    ),
  );
  await settle();

  const journal = host.querySelector("a[data-markdown-link-path]");
  const enter = Object.assign(new window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
  await act(async () => {
    journal?.dispatchEvent(enter);
  });
  expect(opened).toEqual([{ path: "journal.md", folder: false }]);
  expect(enter.defaultPrevented).toBe(true);

  const jump = host.querySelector('a[href="#folder-map"]');
  const click = new window.Event("click", { bubbles: true, cancelable: true });
  await act(async () => {
    jump?.dispatchEvent(click);
  });
  expect(scrolled).toEqual(["folder-map"]);
  expect(click.defaultPrevented).toBe(true);
  await act(async () => root.unmount());
});
