import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, createContext, createElement, type ReactNode, useContext } from "react";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { type FetchStub, type MountedDom, mountDom, settle, stubFetch } from "./browser-test-kit";

installStoragePolyfills();

// Radix dialogs and radios never mount under linkedom; these stand-ins keep what matters here:
// the dialog shows its content while open, and picking a radio calls the group's onValueChange.
const RadioChange = createContext<(value: string) => void>(() => undefined);
const passthrough = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
const realUi = await import("../../ui");
mock.module(import.meta.resolve("../../ui"), () => ({
  ...realUi,
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) => (open ? passthrough({ children }) : null),
  DialogContent: passthrough,
  DialogHeader: passthrough,
  DialogFooter: passthrough,
  DialogTitle: passthrough,
  DialogDescription: passthrough,
  RadioGroup: ({ onValueChange, children }: { onValueChange: (value: string) => void; children?: ReactNode }) =>
    createElement(RadioChange.Provider, { value: onValueChange }, children),
  RadioGroupItem: ({ value, "aria-label": label }: { value: string; "aria-label"?: string }) => {
    const onValueChange = useContext(RadioChange);
    return createElement("button", { type: "button", "aria-label": label, onClick: () => onValueChange(value) });
  },
}));
const { SaveLoginDialog, SAVE_LOGIN_COPY } = (await import(
  "../SaveLoginDialog.tsx?scope-change"
)) as typeof import("../SaveLoginDialog");

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";
const UNCLEAR = "Can't tell where this site's login starts, so it can't be saved or shared.";

function button(document: Document, name: string): HTMLElement | null {
  return ([...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === name || element.getAttribute("aria-label") === name,
  ) ?? null) as HTMLElement | null;
}

describe("the save login dialog", () => {
  let dom: MountedDom;
  let api: FetchStub;

  beforeEach(async () => {
    dom = mountDom();
    api = stubFetch(() => ({ status: 422, body: { code: "browser_site_unclear", message: UNCLEAR } }));
    await dom.render(
      <SaveLoginDialog
        open
        onOpenChange={() => undefined}
        projectId={P}
        projectName="Acme"
        canShare
        tabId={T}
        site="example.com"
      />,
    );
  });

  afterEach(async () => {
    await dom.unmount();
    api.restore();
  });

  test("a refused share points to Just me, and switching to it clears the refusal and keeps Save", async () => {
    await act(async () => button(dom.document, "This project")?.click());
    await act(async () => button(dom.document, "Save login")?.click());
    await settle();
    expect(api.calls.map((call) => call.body)).toEqual([{ scope: "project" }]);
    expect(dom.document.body.textContent).toContain(SAVE_LOGIN_COPY.cantShare);
    expect(button(dom.document, "Save login")).not.toBeNull();

    await act(async () => button(dom.document, "Just me")?.click());
    expect(dom.document.body.textContent).not.toContain(SAVE_LOGIN_COPY.cantShare);
    expect(button(dom.document, "Save login")).not.toBeNull();
  });

  test("the same refusal for Just me is final: no Save, Close instead of Cancel", async () => {
    await act(async () => button(dom.document, "Save login")?.click());
    await settle();
    expect(dom.document.body.textContent).toContain(UNCLEAR);
    expect(button(dom.document, "Save login")).toBeNull();
    expect(button(dom.document, "Close")).not.toBeNull();
  });
});
