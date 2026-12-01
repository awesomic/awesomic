import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ComponentProps, ReactNode } from "react";
import { act, cloneElement, createContext, isValidElement, useContext, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

// Keep the real constants (haptics imports NATIVE_SHELL_PLUGIN); only the shell check is faked.
const realRuntimePlatform = { ...(await import("@/lib/runtime-platform")) };
let native = false;
let mobile = false;
let root: Root | null = null;
let grants: Array<Record<string, unknown>> = [];
let keys: Array<Record<string, unknown>> = [];
let listFails = false;
let listGate: Promise<void> | null = null;
let lastDialogContentProps: {
  onEscapeKeyDown?: (event: Event) => void;
  onPointerDownOutside?: (event: Event) => void;
} = {};

const createKey = mock(async (input: { label: string; scopes: string[] }) => {
  const key = {
    id: "key-new",
    kind: "personal_key",
    label: input.label,
    scopes: input.scopes,
    resource: "https://studio.example/mcp",
    createdAt: "2026-10-07T12:00:00Z",
    lastUsedAt: null,
    last4: "1234",
  };
  keys = [key];
  return { key, token: "awsk_placeholder" };
});
const revoke = mock(async () => undefined);
const toastSuccess = mock(() => undefined);
const toastError = mock(() => undefined);
const deeplink = mock(() => true);
const copy = mock(async () => "copied" as const);

mock.module("@/api/connect-agents", () => ({
  createConnectKey: createKey,
  listConnectGrants: async () => {
    if (listFails) throw new Error("Could not reach Studio.");
    const snapshot = grants;
    if (listGate) await listGate;
    return { grants: snapshot };
  },
  listConnectKeys: async () => ({ keys }),
  revokeConnectEntry: revoke,
}));
mock.module("@/lib/runtime-platform", () => ({ ...realRuntimePlatform, isNativeShell: () => native }));
mock.module("@/lib/app-deeplink", () => ({ openAppDeeplink: deeplink }));
mock.module("@/hooks/use-clipboard", () => ({
  useClipboard: () => ({ copy, copied: false, manualCopy: false }),
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (selector: (state: unknown) => unknown) =>
    selector({ user: { id: "user-1", role: "user", teamRole: "member" } }),
}));
mock.module("sonner", () => ({ toast: { success: toastSuccess, error: toastError } }));
mock.module("@/components/agent-tools/AddCustomAppSheet", () => ({
  canUseTeamCustomAppScope: () => false,
  AddCustomAppSheet: ({ trigger }: { trigger: ReactNode }) => {
    const [open, setOpen] = useState(false);
    return (
      <>
        {isValidElement<ComponentProps<"button">>(trigger)
          ? cloneElement(trigger, { onClick: () => setOpen(true) })
          : trigger}
        {open ? <div role="dialog">Add your own app</div> : null}
      </>
    );
  },
}));
mock.module("react-router-dom", () => ({
  Link: ({ to, children, ...props }: { to: string; children: ReactNode }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
}));

const OpenContext = createContext(true);
const TabContext = createContext("");
const RootPrimitive = ({ open = true, children }: { open?: boolean; children: ReactNode }) => (
  <OpenContext.Provider value={open}>{children}</OpenContext.Provider>
);
const ContentPrimitive = ({ children, ...props }: ComponentProps<"div">) =>
  useContext(OpenContext) ? <div {...props}>{children}</div> : null;
const DialogContentPrimitive = ({
  children,
  showCloseButton: _showCloseButton,
  onEscapeKeyDown: _onEscapeKeyDown,
  onPointerDownOutside: _onPointerDownOutside,
  ...props
}: ComponentProps<"div"> & {
  showCloseButton?: boolean;
  onEscapeKeyDown?: (event: Event) => void;
  onPointerDownOutside?: (event: Event) => void;
}) => {
  lastDialogContentProps = { onEscapeKeyDown: _onEscapeKeyDown, onPointerDownOutside: _onPointerDownOutside };
  return useContext(OpenContext) ? <div {...props}>{children}</div> : null;
};
const Button = ({ asChild: _asChild, ...props }: ComponentProps<"button"> & { asChild?: boolean }) => (
  <button {...props} />
);
mock.module("@/components/ui", () => ({
  Alert: ContentPrimitive,
  AlertDescription: ContentPrimitive,
  AlertDialog: RootPrimitive,
  AlertDialogAction: Button,
  AlertDialogCancel: Button,
  AlertDialogContent: ContentPrimitive,
  AlertDialogDescription: ContentPrimitive,
  AlertDialogFooter: ContentPrimitive,
  AlertDialogHeader: ContentPrimitive,
  AlertDialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  Badge: ContentPrimitive,
  Button,
  Card: ContentPrimitive,
  CardContent: ContentPrimitive,
  CardDescription: ContentPrimitive,
  CardHeader: ContentPrimitive,
  CardTitle: ({ children, ...props }: ComponentProps<"h3">) => <h3 {...props}>{children}</h3>,
  Collapsible: ContentPrimitive,
  CollapsibleContent: ContentPrimitive,
  CollapsibleTrigger: ({ children, ...props }: ComponentProps<"button">) => <button {...props}>{children}</button>,
  Drawer: RootPrimitive,
  DrawerContent: DialogContentPrimitive,
  DrawerDescription: ContentPrimitive,
  DrawerFooter: ContentPrimitive,
  DrawerHeader: ContentPrimitive,
  DrawerTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  Item: ContentPrimitive,
  ItemActions: ContentPrimitive,
  ItemContent: ContentPrimitive,
  ItemDescription: ContentPrimitive,
  ItemGroup: ContentPrimitive,
  ItemMedia: ContentPrimitive,
  ItemTitle: ContentPrimitive,
  Input: (props: ComponentProps<"input">) => <input {...props} />,
  Label: (props: ComponentProps<"label">) => <label {...props} />,
  RadioGroup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  RadioGroupItem: (props: ComponentProps<"input"> & { value: string }) => <input type="radio" {...props} />,
  Dialog: RootPrimitive,
  DialogContent: DialogContentPrimitive,
  DialogDescription: ContentPrimitive,
  DialogFooter: ContentPrimitive,
  DialogHeader: ContentPrimitive,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  Skeleton: ContentPrimitive,
  Tabs: ({ value, children }: { value: string; children: ReactNode }) => (
    <TabContext.Provider value={value}>
      <div>{children}</div>
    </TabContext.Provider>
  ),
  TabsContent: ({ value, children }: { value: string; children: ReactNode }) => (
    <div data-tab-panel={value}>{children}</div>
  ),
  TabsList: ({ children, variant: _variant, ...props }: ComponentProps<"div"> & { variant?: string }) => (
    <div data-tabs-list {...props}>
      {children}
    </div>
  ),
  TabsTrigger: ({ value, children, ...props }: ComponentProps<"button"> & { value: string }) => {
    const selected = useContext(TabContext) === value;
    return (
      <button
        type="button"
        role="tab"
        data-tab={value}
        data-state={selected ? "active" : "inactive"}
        aria-selected={selected}
        {...props}
      >
        {children}
      </button>
    );
  },
  useIsMobile: () => mobile,
}));

const { ConnectAgentsSection } = await import("../ConnectAgentsSection");
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setupDom() {
  const parsed = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.defineProperty(parsed.window, "location", {
    configurable: true,
    value: { origin: "https://studio.example", assign: mock(() => undefined) },
  });
  Object.assign(globalThis, {
    window: parsed.window,
    document: parsed.window.document,
    HTMLElement: parsed.window.HTMLElement,
    Element: parsed.window.Element,
    Node: parsed.window.Node,
    Event: parsed.window.Event,
    MouseEvent: parsed.window.MouseEvent ?? parsed.window.Event,
    navigator: { clipboard: { writeText: async () => undefined } },
    requestAnimationFrame: (callback: FrameRequestCallback) => parsed.window.setTimeout(() => callback(Date.now()), 0),
  });
  parsed.window.requestAnimationFrame = globalThis.requestAnimationFrame;
  if (!("scrollIntoView" in parsed.window.Element.prototype)) {
    Object.defineProperty(parsed.window.Element.prototype, "scrollIntoView", { value: () => undefined });
  }
  const host = parsed.window.document.getElementById("root");
  if (!host) throw new Error("missing root");
  root = createRoot(host);
  return host;
}

async function renderSection() {
  const host = setupDom();
  await act(async () => {
    root?.render(<ConnectAgentsSection />);
    await Promise.resolve();
    await Promise.resolve();
  });
  return host;
}

async function click(element: Element | null) {
  if (!element) throw new Error("missing click target");
  await act(async () => {
    element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  native = false;
  mobile = false;
  grants = [];
  keys = [];
  createKey.mockClear();
  revoke.mockClear();
  toastSuccess.mockClear();
  toastError.mockClear();
  listFails = false;
  listGate = null;
  deeplink.mockClear();
  copy.mockClear();
  lastDialogContentProps = {};
});
afterAll(() => mock.restore());

describe("ConnectAgentsSection", () => {
  test("renders every client as a branded tile and marks the selected tile", async () => {
    const host = await renderSection();
    const clients = ["Claude", "ChatGPT", "Claude Code", "Cursor", "Codex", "Any MCP client"];

    for (const client of clients) {
      const tile = host.querySelector(`[aria-label="${client}"]`);
      expect(tile).not.toBeNull();
      expect(tile?.textContent).toContain(client);
      expect(tile?.querySelector(`[data-client-logo="${client}"]`)).not.toBeNull();
    }

    const selected = host.querySelector('[aria-label="Claude"]');
    expect(selected?.getAttribute("aria-selected")).toBe("true");
    expect(selected?.getAttribute("data-state")).toBe("active");
  });

  test("with nothing connected, the client tiles are the one place to connect", async () => {
    const host = await renderSection();
    const buttons = [...host.querySelectorAll("button")].map((item) => item.textContent?.trim());

    expect(host.textContent?.split("Use Studio from your AI tools").length).toBe(2);
    expect(host.textContent).not.toContain("Nothing is connected yet");
    expect(buttons).not.toContain("Connect Claude");
    expect(buttons).not.toContain("Other tools");
    expect(host.querySelectorAll('[data-tabs-list] [role="tab"]').length).toBe(6);
  });

  test("lists existing connections inside the same card as the client tiles", async () => {
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    const card = [...host.querySelectorAll("h3")].find((item) => item.textContent === "Use Studio from your AI tools")
      ?.parentElement?.parentElement;

    expect(card?.querySelector('[aria-label="Disconnect Claude"]')).not.toBeNull();
    expect(card?.querySelector("[data-tabs-list]")).not.toBeNull();
  });

  test("renders both directions, merges grants and keys, and opens the inbound app sheet", async () => {
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read", "chat"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    keys = [
      {
        id: "key-1",
        kind: "personal_key",
        label: "Build server",
        scopes: ["read"],
        last4: "beef",
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-05T12:00:00Z",
        lastUsedAt: "2026-10-07T12:00:00Z",
      },
    ];
    const host = await renderSection();
    expect(host.textContent).toContain("Use Studio from your AI tools");
    expect(host.textContent).toContain("Use Studio from VS Code and your AI tools through its MCP API");
    expect(host.querySelector('a[href="/docs/capabilities/apps-and-tools"]')?.textContent).toContain(
      "How the MCP API works",
    );
    expect(host.textContent).toContain("Give Studio’s agent your tools");
    expect(host.textContent).toContain("Claude");
    expect(host.textContent).toContain("Access key · awsk_…beef");
    await click(
      [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("Add your own MCP")) ?? null,
    );
    expect(host.textContent).toContain("Add your own app");
  });

  test("hides CLI commands and app deeplinks in the iOS shell and orders browser clients first", async () => {
    native = true;
    const host = await renderSection();
    const tabs = host.querySelector("[data-tabs-list]")?.textContent ?? "";
    expect(tabs.indexOf("Claude")).toBeLessThan(tabs.indexOf("ChatGPT"));
    expect(tabs.indexOf("ChatGPT")).toBeLessThan(tabs.indexOf("Any MCP client"));
    expect(host.textContent).not.toContain("claude mcp add");
    expect(host.textContent).not.toContain("codex mcp add");
    expect(host.textContent).not.toContain("Add to Cursor");
    expect(host.textContent).not.toContain("Install in VS Code");
    expect(host.textContent).not.toContain("Copy as prompt");
  });

  test("copies install prompts only for clients that can install the MCP server themselves", async () => {
    const host = await renderSection();
    const supportedClients = [
      ["claude-code", "Claude Code"],
      ["codex", "Codex"],
      ["cursor", "Cursor"],
      ["any-mcp-client", "Any MCP client"],
    ] as const;

    for (const [tab, client] of supportedClients) {
      const panel = host.querySelector(`[data-tab-panel="${tab}"]`);
      const button = panel?.querySelector(`[aria-label="Copy install prompt for ${client}"]`) ?? null;
      expect(button?.textContent).toContain("Copy as prompt");
      expect(panel?.textContent).toContain(`Paste into ${client} and it sets itself up.`);
      await click(button);
      const copiedPrompt = String(copy.mock.calls.at(-1)?.[0]);
      expect(copiedPrompt).toStartWith("Connect yourself to my Awesomic Studio account through its MCP server.");
      expect(copiedPrompt).toContain("https://studio.example/mcp");
      expect(copiedPrompt).toContain("never ask me to paste a key or token into this chat");
      expect(copiedPrompt).toEndWith("list my Awesomic Studio projects to confirm it works.");
    }

    expect(host.querySelector('[aria-label="Copy install prompt for Claude"]')).toBeNull();
    expect(host.querySelector('[aria-label="Copy install prompt for ChatGPT"]')).toBeNull();
    expect(copy).toHaveBeenCalledTimes(4);
  });

  test("a Copy that cannot reach the clipboard tells the user how to copy by hand instead of going silent", async () => {
    const host = await renderSection();
    const panel = host.querySelector('[data-tab-panel="claude"]');

    copy.mockImplementationOnce(async () => "failed" as const);
    await click(panel?.querySelector('[aria-label="Copy MCP URL"]') ?? null);
    expect(copy.mock.calls.at(-1)?.[0]).toBe("https://studio.example/mcp");
    expect(toastError).toHaveBeenCalledTimes(1);
    const [title, options] = toastError.mock.calls.at(-1) as unknown as [string, { description: unknown }];
    expect(title).toBe("Couldn't copy automatically");
    // The URL is on screen (and selected by the hook), so the toast carries only the shortcut.
    expect(String(options.description)).toMatch(/^Select the text and press (⌘C|Ctrl\+C)\.$/);

    copy.mockImplementationOnce(async () => "failed" as const);
    await click(
      host.querySelector('[data-tab-panel="claude-code"] [aria-label="Copy install prompt for Claude Code"]') ?? null,
    );
    expect(toastError).toHaveBeenCalledTimes(2);
    // The prompt is not on screen, so the toast carries it in a selectable field.
    const [, promptOptions] = toastError.mock.calls.at(-1) as unknown as [string, { description: unknown }];
    expect(typeof promptOptions.description).toBe("object");
  });

  test("routes Cursor and VS Code buttons through the guarded deeplink opener", async () => {
    const host = await renderSection();
    await click([...host.querySelectorAll("button")].find((item) => item.textContent === "Add to Cursor") ?? null);
    await click([...host.querySelectorAll("button")].find((item) => item.textContent === "Install in VS Code") ?? null);
    expect(deeplink).toHaveBeenCalledTimes(2);
    expect(String(deeplink.mock.calls[0]?.[0])).toStartWith("cursor:");
    expect(String(deeplink.mock.calls[1]?.[0])).toStartWith("vscode:");
  });

  test("creates a key, blocks early confirmation, then removes the one-time secret", async () => {
    const host = await renderSection();
    const anyPanel = host.querySelector('[data-tab-panel="any-mcp-client"]');
    await click(
      (anyPanel ? [...anyPanel.querySelectorAll("button")] : []).find((item) =>
        item.textContent?.includes("Create key"),
      ) ?? null,
    );
    const form = document.getElementById("create-connect-key");
    await act(async () => {
      form?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createKey.mock.calls[0]?.[0].scopes).toEqual(["read"]);
    expect(document.body.textContent).toContain("Key created. Copy it now. We show it only once.");
    expect(document.body.textContent).toContain("awsk_placeholder");
    expect(document.querySelector("h3")?.getAttribute("tabindex")).toBe("-1");
    const secret = [...document.querySelectorAll("code")].find((item) => item.textContent === "awsk_placeholder");
    expect(secret?.closest('[aria-hidden="true"]')).not.toBeNull();
    const preventEscape = mock(() => undefined);
    const preventSwipe = mock(() => undefined);
    lastDialogContentProps.onEscapeKeyDown?.({ preventDefault: preventEscape } as unknown as Event);
    lastDialogContentProps.onPointerDownOutside?.({ preventDefault: preventSwipe } as unknown as Event);
    expect(preventEscape).toHaveBeenCalledTimes(1);
    expect(preventSwipe).toHaveBeenCalledTimes(1);
    const confirm = [...document.querySelectorAll("button")].find((item) =>
      item.textContent?.includes("I’ve copied it"),
    );
    expect(confirm?.getAttribute("aria-disabled")).toBe("true");
    await click(confirm ?? null);
    expect(document.body.textContent).toContain("awsk_placeholder");
    await act(async () => await new Promise((resolve) => setTimeout(resolve, 1_550)));
    await click(confirm ?? null);
    expect(document.body.textContent).not.toContain("awsk_placeholder");
    expect(host.textContent).toContain("awsk_…1234");
  }, 5_000);

  test("confirms disconnect, revokes through the API, removes the row, and shows the exact toast", async () => {
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    await click(host.querySelector('[aria-label="Disconnect Claude"]'));
    expect(document.body.textContent).toContain("Connected Oct");
    await click(
      [...document.querySelectorAll("button")].filter((item) => item.textContent === "Disconnect").at(-1) ?? null,
    );
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[aria-label="Disconnect Claude"]')).toBeNull();
    expect(toastSuccess).toHaveBeenCalledWith(
      "Claude disconnected. It may still show as connected in Claude until you open it.",
    );
  });

  test("shows a load error with Try again, and recovers on retry", async () => {
    listFails = true;
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    expect(host.textContent).toContain("Could not reach Studio.");
    listFails = false;
    await click([...host.querySelectorAll("button")].find((item) => item.textContent === "Try again") ?? null);
    expect(host.textContent).not.toContain("Could not reach Studio.");
    expect(host.querySelector('[aria-label="Disconnect Claude"]')).not.toBeNull();
  });

  test("keeps the dialog open with an error and no secret when key creation fails", async () => {
    createKey.mockImplementationOnce(async () => {
      throw new Error("Key limit reached.");
    });
    const host = await renderSection();
    const anyPanel = host.querySelector('[data-tab-panel="any-mcp-client"]');
    await click(
      (anyPanel ? [...anyPanel.querySelectorAll("button")] : []).find((item) =>
        item.textContent?.includes("Create key"),
      ) ?? null,
    );
    await act(async () => {
      document
        .getElementById("create-connect-key")
        ?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("Key limit reached.");
    expect(document.body.textContent).not.toContain("awsk_placeholder");
    expect(document.body.textContent).not.toContain("Key created.");
  });

  test("keeps the row and shows an error toast when revoking fails", async () => {
    revoke.mockImplementationOnce(async () => {
      throw new Error("Studio is offline.");
    });
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    await click(host.querySelector('[aria-label="Disconnect Claude"]'));
    await click(
      [...document.querySelectorAll("button")].filter((item) => item.textContent === "Disconnect").at(-1) ?? null,
    );
    expect(toastError).toHaveBeenCalledWith("Studio is offline.");
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-label="Disconnect Claude"]')).not.toBeNull();
  });

  test("moves focus to the next row after a disconnect", async () => {
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
      {
        id: "grant-2",
        kind: "oauth",
        label: "ChatGPT",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-05T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    const focused: Array<string | null> = [];
    const prototype = window.HTMLElement.prototype;
    const originalFocus = Object.getOwnPropertyDescriptor(prototype, "focus");
    Object.defineProperty(prototype, "focus", {
      configurable: true,
      value(this: HTMLElement) {
        focused.push(this.getAttribute("aria-label"));
      },
    });
    try {
      await click(host.querySelector('[aria-label="Disconnect Claude"]'));
      await click(
        [...document.querySelectorAll("button")].filter((item) => item.textContent === "Disconnect").at(-1) ?? null,
      );
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
      expect(host.querySelector('[aria-label="Disconnect Claude"]')).toBeNull();
      expect(focused.at(-1)).toBe("Disconnect ChatGPT");
    } finally {
      if (originalFocus) Object.defineProperty(prototype, "focus", originalFocus);
      else delete (prototype as { focus?: unknown }).focus;
    }
  });

  test("moves focus to the card heading after the last connection is disconnected", async () => {
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    const focused: Array<string | null> = [];
    const prototype = window.HTMLElement.prototype;
    const originalFocus = Object.getOwnPropertyDescriptor(prototype, "focus");
    Object.defineProperty(prototype, "focus", {
      configurable: true,
      value(this: HTMLElement) {
        focused.push(this.textContent);
      },
    });
    try {
      await click(host.querySelector('[aria-label="Disconnect Claude"]'));
      await click(
        [...document.querySelectorAll("button")].filter((item) => item.textContent === "Disconnect").at(-1) ?? null,
      );
      await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
      expect(host.querySelector('[aria-label="Disconnect Claude"]')).toBeNull();
      expect(focused.at(-1)).toBe("Use Studio from your AI tools");
    } finally {
      if (originalFocus) Object.defineProperty(prototype, "focus", originalFocus);
      else delete (prototype as { focus?: unknown }).focus;
    }
  });

  test("a list load that started before a revoke does not bring the revoked row back", async () => {
    grants = [
      {
        id: "grant-1",
        kind: "oauth",
        label: "Claude",
        scopes: ["read"],
        resource: "https://studio.example/mcp",
        createdAt: "2026-10-06T12:00:00Z",
        lastUsedAt: null,
      },
    ];
    const host = await renderSection();
    let release: () => void = () => undefined;
    listGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await click(host.querySelector('[aria-label="Disconnect Claude"]'));
    await act(async () => {
      window.dispatchEvent(new window.Event("focus"));
      await Promise.resolve();
    });
    await click(
      [...document.querySelectorAll("button")].filter((item) => item.textContent === "Disconnect").at(-1) ?? null,
    );
    expect(host.querySelector('[aria-label="Disconnect Claude"]')).toBeNull();
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(host.querySelector('[aria-label="Disconnect Claude"]')).toBeNull();
  });
});
