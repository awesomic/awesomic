import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const detail = {
  toolkit: "calendar",
  actions: [
    { name: "Create event", description: "Adds an event." },
    { name: "Find event", description: "Finds an event." },
  ],
  triggers: [],
};
let resolveDetail: ((value: typeof detail) => void) | null = null;
const fetchExploreAppDetail = mock(
  () =>
    new Promise<typeof detail>((resolve) => {
      resolveDetail = resolve;
    }),
);

mock.module("@/api/explore-detail", () => ({ fetchExploreAppDetail }));
mock.module("@/components/apps/AppLogo", () => ({ AppLogo: () => <span data-app-logo /> }));
mock.module("@/components/apps/AppTrustBadge", () => ({ AppTrustBadge: () => <span>Verified</span> }));
mock.module("@/components/ui", () => ({
  Alert: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ConfirmDialog: ({
    open,
    title,
    onConfirm,
    onOpenChange,
  }: {
    open: boolean;
    title: ReactNode;
    onConfirm: () => void;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="alertdialog">
        {title}
        <button
          type="button"
          data-confirm
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          Confirm
        </button>
      </div>
    ) : null,
  Skeleton: () => <div data-skeleton />,
  Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsList: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div role="tablist" {...props}>
      {children}
    </div>
  ),
  TabsTrigger: ({ children, value, ...props }: { children?: ReactNode; value: string; className?: string }) => (
    <button type="button" role="tab" data-value={value} {...props}>
      {children}
    </button>
  ),
}));
mock.module("../ExploreDetailLayout", () => ({
  ExploreDetailLayout: ({ body, actions }: { body?: ReactNode; actions?: ReactNode }) => (
    <main>
      {body}
      {actions}
    </main>
  ),
}));
mock.module("../TrustColumn", () => ({ TrustColumn: () => <aside /> }));
mock.module("../TryAskingList", () => ({
  TryAskingList: ({ useCases, attachment }: { useCases: string[]; attachment: { ref: string } }) => (
    <section data-try-asking={attachment.ref}>{useCases.join("|")}</section>
  ),
}));

const { AppDetailBody } = await import("../AppDetailBody");

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  fetchExploreAppDetail.mockClear();
});

afterAll(() => mock.restore());

const calendar = {
  toolkit: "calendar",
  name: "Calendar",
  description: "Plan and find events.",
  logoUrl: "/calendar.svg",
  categories: ["Productivity"],
  trust: "verified" as const,
  connectKind: "oauth2" as const,
  connectsVia: "partner" as const,
  signInLabel: null,
  connected: false,
};

function mountRoot(): HTMLElement {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    SVGElement: dom.window.SVGElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = dom.document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  return container as unknown as HTMLElement;
}

describe("AppDetailBody connection state", () => {
  test("a paused app offers Resume, and an expired sign-in offers Reconnect", () => {
    const container = mountRoot();
    const onResume = mock(() => undefined);
    const onConnect = mock(() => undefined);
    const primary = () =>
      [...container.querySelectorAll("button")].find((button) =>
        ["Resume", "Reconnect", "Add", "Use in message"].includes(button.textContent ?? ""),
      );

    act(() => root?.render(<AppDetailBody app={{ ...calendar, state: "paused" }} onResume={onResume} />));
    expect(container.textContent).toContain("Paused — agents can't use Calendar");
    act(() => primary()?.click());
    expect(onResume).toHaveBeenCalledTimes(1);

    act(() => root?.render(<AppDetailBody app={{ ...calendar, state: "reconnect" }} onConnect={onConnect} />));
    expect(primary()?.textContent).toBe("Reconnect");
    act(() => primary()?.click());
    expect(onConnect).toHaveBeenCalledTimes(1);
  });

  test("Remove asks first and only then signs out, for a paused or expired app too; no Remove without a connection", () => {
    const container = mountRoot();
    const onRemove = mock(() => undefined);
    const removeButton = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Remove");

    for (const state of ["connected", "paused", "reconnect"] as const) {
      onRemove.mockClear();
      act(() =>
        root?.render(
          <AppDetailBody app={{ ...calendar, connected: state === "connected", state }} onRemove={onRemove} />,
        ),
      );
      expect(container.querySelector('[role="alertdialog"]')).toBeNull();
      expect(removeButton()).toBeDefined();
      act(() => removeButton()?.click());
      expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("Remove Calendar?");
      expect(onRemove).not.toHaveBeenCalled();
      act(() => container.querySelector<HTMLButtonElement>("[data-confirm]")?.click());
      expect(onRemove).toHaveBeenCalledTimes(1);
    }

    act(() => root?.render(<AppDetailBody app={calendar} />));
    expect(removeButton()).toBeUndefined();
  });

  test("Try asking shows the app's use cases with its chip, and nothing when it has none", () => {
    const container = mountRoot();
    act(() => root?.render(<AppDetailBody app={{ ...calendar, useCases: ["What's on tomorrow?", "Book a call"] }} />));
    expect(container.querySelector("[data-try-asking]")?.getAttribute("data-try-asking")).toBe("calendar");
    expect(container.textContent).toContain("What's on tomorrow?|Book a call");

    act(() => root?.render(<AppDetailBody app={{ ...calendar, useCases: [] }} />));
    expect(container.querySelector("[data-try-asking]")).toBeNull();
  });
});

describe("AppDetailBody", () => {
  test("adds fetched action and trigger counts to the tab labels, including zero", async () => {
    const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document: dom.document,
      window: dom.window,
      navigator: dom.window.navigator,
      HTMLElement: dom.window.HTMLElement,
      Element: dom.window.Element,
      SVGElement: dom.window.SVGElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = dom.document.getElementById("root");
    if (!container) throw new Error("missing root");
    root = createRoot(container as unknown as HTMLElement);

    act(() => {
      root?.render(
        <AppDetailBody
          app={{
            toolkit: "calendar",
            name: "Calendar",
            description: "Plan and find events.",
            logoUrl: "/calendar.svg",
            categories: ["Productivity"],
            trust: "verified",
            connectKind: "oauth2",
            connectsVia: "partner",
            signInLabel: null,
            connected: false,
          }}
        />,
      );
    });

    const labels = () => [...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent);
    expect(fetchExploreAppDetail).toHaveBeenCalledWith("calendar");
    expect(labels()).toEqual(["Actions", "Triggers"]);

    const tabList = container.querySelector('[role="tablist"]');
    expect(tabList?.getAttribute("data-trend-categories")).not.toBeNull();
    expect(tabList?.className).toContain("w-full");
    for (const tab of container.querySelectorAll('[role="tab"]')) expect(tab.className).toContain("flex-1");

    await act(async () => resolveDetail?.(detail));

    expect(labels()).toEqual(["Actions 2", "Triggers 0"]);
  });
});
