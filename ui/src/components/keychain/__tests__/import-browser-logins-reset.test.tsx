import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import { stubFetch } from "../../browser/__tests__/browser-test-kit";
import { buttonByText, flush, setupKeychainDom } from "./keychain-test-dom";

// The real Radix dialog, mounted the way the other Keychain sheets are tested: a module mock of
// `@/components/ui` here would leak into the sibling suites that share this lane's process.
const { ImportBrowserLoginsSheet } = await import("../ImportBrowserLoginsSheet");

const TOO_BIG = "That file is over 1 MB. Export only the sites you need.";

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

function mountSheet() {
  const dom = setupKeychainDom();
  root = dom.root;
  const openChanges: boolean[] = [];
  const show = async (open: boolean) => {
    act(() => {
      root?.render(
        <ImportBrowserLoginsSheet
          open={open}
          onOpenChange={(next) => openChanges.push(next)}
          onImported={() => undefined}
        />,
      );
    });
    await flush();
  };
  return { body: dom.body, openChanges, show };
}

async function chooseFile(body: HTMLElement, file: { size: number; text: () => Promise<string> }) {
  const input = body.querySelector("input[type=file]") as HTMLInputElement | null;
  if (!input) throw new Error("no file input");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await flush();
  await flush();
}

describe("the cookie file sheet", () => {
  test("a Keychain over its login limit says so in the server's words; other failures get plain copy", async () => {
    const limit = "You can keep up to 150 site logins. Delete some logins or import a file with fewer sites.";
    let body: unknown = { code: "browser_login_limit", message: limit };
    const api = stubFetch(() => ({ status: 422, body }));
    try {
      const sheet = mountSheet();
      await sheet.show(true);
      await chooseFile(sheet.body, { size: 10, text: async () => "[]" });
      expect(sheet.body.textContent).toContain(limit);

      body = { code: "browser_unavailable", message: "upstream connect error 10.0.0.4" };
      await chooseFile(sheet.body, { size: 10, text: async () => "[]" });
      expect(sheet.body.textContent).not.toContain("upstream");
      expect(sheet.body.textContent).toContain("We couldn't read that file.");
    } finally {
      api.restore();
    }
  });

  test("Cancel resets it, so opening it again starts fresh", async () => {
    const sheet = mountSheet();
    await sheet.show(true);
    await chooseFile(sheet.body, { size: 2_000_000, text: async () => "" });
    expect(sheet.body.textContent).toContain(TOO_BIG);

    act(() => buttonByText(sheet.body, "Cancel").click());
    expect(sheet.openChanges).toEqual([false]);

    await sheet.show(false);
    await sheet.show(true);
    expect(sheet.body.textContent).not.toContain(TOO_BIG);
  });
});
