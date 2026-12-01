import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode, TextareaHTMLAttributes } from "react";
import { act, createContext, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import * as uiActual from "../../ui";

installStoragePolyfills();

// Radix portals cannot mount in the test DOM; render the dialog and radio group inline.
const RadioContext = createContext<(value: string) => void>(() => {});
mock.module("@/components/ui", () => ({
  ...uiActual,
  Button: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => (
    <button {...props}>{children}</button>
  ),
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <footer>{children}</footer>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  Label: ({ children }: { children?: ReactNode }) => <label>{children}</label>,
  RadioGroup: ({ children, onValueChange }: { children?: ReactNode; onValueChange: (value: string) => void }) => (
    <RadioContext.Provider value={onValueChange}>
      <div role="radiogroup">{children}</div>
    </RadioContext.Provider>
  ),
  RadioGroupItem: ({ value }: { value: string }) => {
    const select = useContext(RadioContext);
    return <button type="button" role="radio" aria-checked={false} data-value={value} onClick={() => select(value)} />;
  },
  Textarea: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
  // The menu renders inline; an item's onSelect becomes its click.
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div role="menu">{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
    <button type="button" role="menuitem" onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  ConfirmDialog: ({
    open,
    title,
    description,
    onConfirm,
  }: {
    open: boolean;
    title: ReactNode;
    description?: ReactNode;
    onConfirm: () => void;
  }) =>
    open ? (
      <div role="alertdialog">
        <h2>{title}</h2>
        <p>{description}</p>
        <button type="button" onClick={onConfirm}>
          Block
        </button>
      </div>
    ) : null,
}));

const { useAuthStore } = await import("../../../stores/auth-store");
const { useGalleryStore } = await import("../../../stores/gallery-store");
const { ReportContentButton, REPORT_SUBMITTED_TOAST, BLOCK_CONFIRM_DESCRIPTION } = await import(
  "../ReportContentButton"
);

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toastSuccess = spyOn(toast, "success").mockImplementation(() => "");
const toastError = spyOn(toast, "error").mockImplementation(() => "");
const sent: unknown[] = [];
const urls: string[] = [];
let respondStatus = 201;

const originalFetch = globalThis.fetch;
globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  urls.push(String(input));
  sent.push(JSON.parse(String(init?.body)));
  if (String(input).endsWith("/user-blocks")) {
    return new Response(JSON.stringify({ blocked: true }), {
      status: 201,
      headers: { "Content-Type": "application/json" },
    });
  }
  const body =
    respondStatus < 300
      ? { id: "report-1", status: "open" }
      : { error: "ValidationError", message: "You can't report your own content" };
  return new Response(JSON.stringify(body), {
    status: respondStatus,
    headers: { "Content-Type": "application/json" },
  });
}) as unknown as typeof fetch;

let root: Root | null = null;
let nativeShell = false;

function setupDom(): HTMLElement {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
  });
  if (nativeShell) {
    Object.assign(window, {
      __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
    });
  }
  const container = window.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

function signIn(id: string | null) {
  useAuthStore.setState({
    user: id ? ({ id, email: `${id}@example.test`, name: id } as never) : null,
    token: id ? "token" : null,
    isLoading: false,
  });
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitForOutcome(outcome: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (outcome()) return;
    await act(flush);
  }
  throw new Error("timed out waiting for the report action outcome");
}

async function click(element: Element | null | undefined) {
  if (!element) throw new Error("missing element");
  await act(async () => {
    (element as HTMLElement).click();
    await flush();
  });
}

function button(container: Element, text: string) {
  return [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
}

async function renderButton(props: Partial<Parameters<typeof ReportContentButton>[0]> = {}) {
  const container = setupDom();
  await act(async () => {
    root?.render(<ReportContentButton target={{ type: "gallery_item", id: "item-1" }} {...props} />);
    await flush();
  });
  return container;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  sent.length = 0;
  urls.length = 0;
  nativeShell = false;
  // linkedom's window falls through to globalThis, so the shell handshake must not outlive its test.
  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  delete (globalThis as { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  respondStatus = 201;
  toastSuccess.mockClear();
  toastError.mockClear();
  signIn(null);
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  toastSuccess.mockRestore();
  toastError.mockRestore();
  mock.restore();
});

describe("ReportContentButton", () => {
  test("the iOS app shows no Report or Block on the viewer's own trend, even with a private profile", async () => {
    nativeShell = true;
    signIn("viewer-1");
    // A private author has no ownerId on the public payload; the page passes ownView instead.
    const container = await renderButton({ ownView: true, block: { creatorName: "Ada" } });
    expect(container.textContent).toBe("");
    expect(container.querySelector('[role="menuitem"]')).toBeNull();
  });

  test("is hidden for signed-out viewers and for the owner", async () => {
    expect((await renderButton()).textContent).toBe("");
    act(() => root?.unmount());
    signIn("owner-1");
    expect((await renderButton({ ownerId: "owner-1" })).textContent).toBe("");
    act(() => root?.unmount());
    expect((await renderButton({ ownView: true })).textContent).toBe("");
  });

  test("sends the chosen reason and note, then thanks the viewer", async () => {
    signIn("viewer-1");
    const container = await renderButton({ ownerId: "owner-1" });
    await click(button(container, "Report"));
    const dialog = container.querySelector('[role="dialog"]');
    if (!dialog) throw new Error("dialog did not open");
    for (const label of [
      "Spam or scam",
      "Sexual content",
      "Violence or harm",
      "Hate or harassment",
      "Copyright or impersonation",
      "Other",
    ]) {
      expect(dialog.textContent).toContain(label);
    }
    expect(button(dialog, "Send report")?.hasAttribute("disabled")).toBe(true);
    await click(dialog.querySelector('[data-value="hate"]'));
    const note = dialog.querySelector("textarea");
    expect(note?.outerHTML.toLowerCase()).toContain('maxlength="500"');
    await click(button(dialog, "Send report"));
    await waitForOutcome(() => toastSuccess.mock.calls.length > 0);

    expect(sent).toEqual([{ target_type: "gallery_item", target_id: "item-1", reason: "hate" }]);
    expect(toastSuccess).toHaveBeenCalledWith(REPORT_SUBMITTED_TOAST);
    expect(REPORT_SUBMITTED_TOAST).toBe("Thanks — our team will review this report.");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  test("keeps the dialog open and shows the server's reason on a rejected report", async () => {
    signIn("viewer-1");
    respondStatus = 400;
    const container = await renderButton();
    await click(button(container, "Report"));
    const dialog = container.querySelector('[role="dialog"]');
    await click(dialog?.querySelector('[data-value="spam"]'));
    await click(button(dialog as Element, "Send report"));
    await waitForOutcome(() => toastError.mock.calls.length > 0);
    expect(toastError).toHaveBeenCalledWith("You can't report your own content");
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe("Report and Block creator in the iOS app", () => {
  const block = { creatorName: "Ada" };

  test("the web keeps the plain Report button even when the creator can be blocked", async () => {
    signIn("viewer-1");
    const container = await renderButton({ ownerId: "owner-1", block });
    expect(button(container, "Report")).toBeDefined();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(container.textContent).not.toContain("Block creator");
  });

  test("the iOS app puts Report and Block creator in one menu", async () => {
    nativeShell = true;
    signIn("viewer-1");
    const container = await renderButton({ ownerId: "owner-1", block });
    const items = [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent);
    expect(items).toEqual(["Report", "Block creator"]);
    expect(container.querySelector('[aria-label="More actions"]')).not.toBeNull();

    await click(container.querySelectorAll('[role="menuitem"]')[0]);
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain("Report this content");
  });

  test("the iOS app without a blockable creator keeps the plain Report button", async () => {
    nativeShell = true;
    signIn("viewer-1");
    const container = await renderButton({ ownerId: "owner-1" });
    expect(button(container, "Report")).toBeDefined();
    expect(container.textContent).not.toContain("Block creator");
  });

  test("Block creator asks first, then blocks by naming the work", async () => {
    nativeShell = true;
    signIn("viewer-1");
    let blocked = 0;
    const container = await renderButton({ ownerId: "owner-1", block: { ...block, onBlocked: () => blocked++ } });
    await click(container.querySelectorAll('[role="menuitem"]')[1]);
    const confirm = container.querySelector('[role="alertdialog"]');
    expect(confirm?.textContent).toContain("Block Ada?");
    expect(confirm?.textContent).toContain(BLOCK_CONFIRM_DESCRIPTION);
    expect(BLOCK_CONFIRM_DESCRIPTION).toBe("You won't see their work in Trends or on their profile.");
    expect(sent).toEqual([]);
    useGalleryStore.setState({ sections: [], liked: { items: [], total: 0 } });

    await click(button(confirm as Element, "Block"));
    await waitForOutcome(() => toastSuccess.mock.calls.length > 0);
    expect(urls.at(-1)).toEndWith("/user-blocks");
    expect(sent).toEqual([{ target_type: "gallery_item", target_id: "item-1" }]);
    expect(toastSuccess).toHaveBeenCalledWith("Blocked Ada");
    expect(blocked).toBe(1);
    // Cached Trends lists are dropped so the blocked creator's work is refetched away.
    expect(useGalleryStore.getState().sections).toBeNull();
    expect(useGalleryStore.getState().liked).toBeNull();
  });
});
