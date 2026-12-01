import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, forwardRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import * as __uiActual from "../../ui";

installStoragePolyfills();

const passthrough = ({ children }: { children?: ReactNode }) => createElement("div", {}, children);
mock.module(import.meta.resolve("@/components/ui"), () => ({
  ...__uiActual,
  AlertDialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement("div", {}, children) : null,
  AlertDialogAction: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", { ...props, type: props.type ?? "button" }, props.children),
  AlertDialogCancel: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", { ...props, type: props.type ?? "button" }, props.children),
  AlertDialogContent: passthrough,
  AlertDialogDescription: passthrough,
  AlertDialogFooter: passthrough,
  AlertDialogHeader: passthrough,
  AlertDialogTitle: passthrough,
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement("button", { ...props, type: props.type ?? "button" }, props.children),
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? createElement("div", {}, children) : null,
  DialogContent: passthrough,
  DialogDescription: passthrough,
  DialogFooter: passthrough,
  DialogHeader: passthrough,
  DialogTitle: passthrough,
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    id?: string;
    disabled?: boolean;
  }) =>
    createElement("button", {
      ...props,
      type: "button",
      role: "checkbox",
      "aria-checked": String(Boolean(checked)),
      onClick: () => onCheckedChange?.(!checked),
    }),
  Empty: passthrough,
  EmptyContent: passthrough,
  EmptyDescription: passthrough,
  EmptyHeader: passthrough,
  EmptyMedia: passthrough,
  EmptyTitle: passthrough,
  Field: passthrough,
  FieldContent: passthrough,
  FieldDescription: passthrough,
  FieldError: ({ children }: { children?: ReactNode }) => createElement("div", { role: "alert" }, children),
  FieldLabel: (props: React.LabelHTMLAttributes<HTMLLabelElement>) => createElement("label", props, props.children),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement("input", props),
  // A native <select> stands in for the Radix one so the test can pick a category.
  Select: ({
    value,
    onValueChange,
    disabled,
    children,
  }: {
    value?: string;
    onValueChange?: (value: string) => void;
    disabled?: boolean;
    children?: ReactNode;
  }) =>
    createElement(
      "select",
      {
        id: "memory-add-category",
        value,
        disabled,
        onChange: (event: { target: { value: string } }) => onValueChange?.(event.target.value),
      },
      children,
    ),
  SelectContent: ({ children }: { children?: ReactNode }) => children,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) =>
    createElement("option", { value }, children),
  SelectTrigger: () => null,
  SelectValue: () => null,
  Switch: ({
    checked,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    "aria-label"?: string;
    disabled?: boolean;
  }) =>
    createElement("button", {
      ...props,
      type: "button",
      role: "switch",
      "aria-checked": String(Boolean(checked)),
      onClick: () => onCheckedChange?.(!checked),
    }),
  Textarea: forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>((props, ref) =>
    createElement("textarea", { ...props, ref }, props.children),
  ),
}));

const { MemoryPage } = await import("../MemoryPage");
const { useMemorySettings } = await import("../use-memory-settings");

// Mirrors how AccountSettingsPanel wires the hook to the page.
function MemoryPageHarness({ onOpenImport = () => {} }: { onOpenImport?: () => void }) {
  const memory = useMemorySettings();
  return createElement(MemoryPage, { ...memory, onOpenImport });
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const baseItems = [
  {
    id: "memory-preference",
    category: "preferences",
    content: "Keep answers concise",
    created_at: "2026-09-09T10:00:00Z",
    updated_at: "2026-09-09T10:00:00Z",
    source_kind: "manual_import",
    source_message_id: null,
    revision: 1,
  },
  {
    id: "memory-profile",
    category: "profile",
    content: "I lead product at Acme",
    created_at: "2026-09-09T10:00:00Z",
    updated_at: "2026-09-09T10:00:00Z",
    source_kind: "agent_explicit",
    source_message_id: "11111111-1111-4111-8111-111111111111",
    revision: 2,
  },
  {
    id: "memory-topic",
    category: "topics",
    content: "AI design workflows",
    created_at: "2026-09-09T10:00:00Z",
    updated_at: "2026-09-09T10:00:00Z",
    source_kind: "manual_edit",
    source_message_id: "22222222-2222-4222-8222-222222222222",
    revision: 1,
  },
];

let root: Root | null = null;
let container: HTMLElement;
let deleted = false;
let refreshEnabled = true;
const mutationIfMatches: string[] = [];
const originalFetch = globalThis.fetch;

function setupDom() {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent ?? window.Event,
    navigator: window.navigator,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
  });
  container = window.document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textarea), "value")?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new window.Event("input", { bubbles: true }));
  textarea.dispatchEvent(new window.Event("change", { bubbles: true }));
}

function refreshSettingsResponse() {
  return Response.json({
    enabled: refreshEnabled,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    window_start_minute: 120,
    provider: "cursor",
    model: "cursor/gemini-3.7-flash-high",
    monthly_cap_usd: 0.2,
    per_run_cap_usd: 0.01,
    consecutive_failures: 0,
    paused_reason: null,
    last_status: null,
    last_started_at: null,
    last_finished_at: null,
  });
}

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  deleted = false;
  refreshEnabled = true;
  mutationIfMatches.length = 0;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("MemoryPage", () => {
  test("groups every item and completes edit and confirmed delete flows", async () => {
    setupDom();
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory/refresh-settings") && method === "GET") return refreshSettingsResponse();
      if (url.endsWith("/memory/refresh-settings") && method === "PATCH") {
        refreshEnabled = (JSON.parse(String(init?.body)) as { enabled: boolean }).enabled;
        return refreshSettingsResponse();
      }
      if (url.endsWith("/memory") && method === "GET") {
        return new Response(
          JSON.stringify({
            items: deleted ? baseItems.slice(1) : baseItems,
            rendered_bytes: deleted ? 48 : 72,
            rendered_limit_bytes: 16384,
            admission_tokens: deleted ? 24 : 36,
            admission_limit_tokens: 20000,
            admission_token_limit: 20000,
            token_estimator: "utf8_bytes_div_2_v1",
            revision: deleted ? 9 : 1,
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/memory/transfer") && method === "POST") {
        return Response.json({
          action: {
            action_id: "action-1",
            task_id: "task-1",
            session_id: "session-1",
            message_id: "message-1",
            reused: false,
            queued: true,
          },
        });
      }
      if (url.endsWith("/memory/memory-preference") && method === "PATCH") {
        mutationIfMatches.push(new Headers(init?.headers).get("If-Match") ?? "");
        return new Response(
          JSON.stringify({
            item: { ...baseItems[0], content: "Keep every answer concise" },
            rendered_bytes: 80,
            rendered_limit_bytes: 16384,
            admission_tokens: 40,
            admission_limit_tokens: 20000,
            token_estimator: "utf8_bytes_div_2_v1",
            revision: 8,
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/memory/memory-preference") && method === "DELETE") {
        mutationIfMatches.push(new Headers(init?.headers).get("If-Match") ?? "");
        deleted = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <MemoryPageHarness />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Profile");
    expect(container.textContent).toContain("Preferences");
    expect(container.textContent).toContain("I lead product at Acme");
    expect(container.textContent).toContain("Topics");
    expect(container.textContent).toContain("AI design workflows");
    expect(container.textContent).toContain(
      "the messages you wrote here and updates the Memory it saved automatically",
    );
    expect(container.textContent).not.toContain("messages you authored in your private chats");
    // The daily refresh writes only what it saved itself; the disclosure must say so.
    expect(container.textContent).toContain("never rewrites an item you imported or edited yourself");
    const refreshSwitch = container.querySelector<HTMLButtonElement>('button[aria-label="Daily refresh"]');
    expect(refreshSwitch?.getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      refreshSwitch?.click();
      await Promise.resolve();
    });
    expect(refreshSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain("Daily refresh paused.");

    const openImport = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Import",
    );
    expect(openImport).toBeDefined();

    const edit = container.querySelector<HTMLButtonElement>('button[aria-label="Edit this preferences memory"]');
    await act(async () => edit?.click());
    const editor = document.querySelector<HTMLTextAreaElement>("#memory-edit-memory-preference");
    if (!editor) throw new Error("missing memory editor");
    await act(async () => setTextareaValue(editor, "Keep every answer concise"));
    const save = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Save",
    );
    await act(async () => {
      save?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Keep every answer concise");
    expect(container.textContent).toContain("Memory updated.");

    const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Delete this preferences memory"]');
    await act(async () => remove?.click());
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Delete",
    );
    await act(async () => {
      confirm?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Keep every answer concise");
    expect(container.textContent).toContain("Memory deleted.");
    expect(mutationIfMatches).toEqual(["1", "8"]);
  });

  test("adds an item by hand, then refuses the same text again and keeps the draft", async () => {
    setupDom();
    const posted: unknown[] = [];
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory/refresh-settings") && method === "GET") return refreshSettingsResponse();
      if (url.endsWith("/memory") && method === "GET") {
        return Response.json({ items: [], rendered_bytes: 0, rendered_limit_bytes: 16384, revision: 3 });
      }
      if (url.endsWith("/memory") && method === "POST") {
        posted.push(JSON.parse(String(init?.body)));
        // The server answers after a beat, as it does on a busy runner.
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (posted.length > 1) return Response.json({ code: "memory_duplicate" }, { status: 409 });
        return Response.json(
          {
            item: {
              id: "memory-added",
              category: "topics",
              content: "Open-source launch on October 21",
              created_at: "2026-10-13T19:00:00Z",
              updated_at: "2026-10-13T19:00:00Z",
              source_kind: "manual_edit",
              source_message_id: null,
              revision: 1,
            },
            rendered_bytes: 64,
            rendered_limit_bytes: 16384,
            revision: 4,
          },
          { status: 201 },
        );
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <MemoryPageHarness />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const buttonByText = (text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text);
    async function addItem(content: string) {
      await act(async () => buttonByText("Add")?.click());
      const category = document.querySelector<HTMLSelectElement>("#memory-add-category");
      const text = document.querySelector<HTMLTextAreaElement>("#memory-add-content");
      if (!category || !text) throw new Error("missing add form");
      await act(async () => {
        // linkedom's select.value is read-only; it reads the selected option instead.
        for (const option of category.querySelectorAll("option")) option.selected = option.value === "topics";
        category.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await act(async () => setTextareaValue(text, content));
      const sent = posted.length;
      await act(async () => {
        buttonByText("Save")?.click();
        // Wait on the request and its settled state, not a fixed number of ticks: a loaded CI runner needs more.
        for (let tick = 0; tick < 200 && (posted.length === sent || buttonByText("Saving…")); tick += 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      });
    }

    await addItem("Open-source launch on October 21");
    expect(posted[0]).toEqual({ category: "topics", content: "Open-source launch on October 21" });
    expect(container.textContent).toContain("Memory added.");
    expect(container.textContent).toContain("Open-source launch on October 21");
    expect(container.textContent).toContain("Added or edited in Settings");
    expect(document.querySelector("#memory-add-content")).toBeNull();

    await addItem("Open-source launch on October 21");
    expect(posted).toHaveLength(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("This is already in your Memory.");
    expect(document.querySelector<HTMLTextAreaElement>("#memory-add-content")?.value).toBe(
      "Open-source launch on October 21",
    );
  });

  test("reloads instead of appending when Memory changed elsewhere before the add landed", async () => {
    setupDom();
    let gets = 0;
    const item = (id: string, content: string) => ({
      id,
      category: "topics",
      content,
      created_at: "2026-10-13T19:00:00Z",
      updated_at: "2026-10-13T19:00:00Z",
      source_kind: "manual_edit",
      source_message_id: null,
      revision: 1,
    });
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory/refresh-settings") && method === "GET") return refreshSettingsResponse();
      if (url.endsWith("/memory") && method === "GET") {
        gets += 1;
        // The second read sees what a chat saved in the meantime, next to the hand-added item.
        const items =
          gets === 1 ? [] : [item("memory-chat", "Saved from a chat"), item("memory-added", "Added by hand")];
        return Response.json({ items, rendered_bytes: 0, rendered_limit_bytes: 16384, revision: gets === 1 ? 3 : 6 });
      }
      if (url.endsWith("/memory") && method === "POST") {
        // Revision 3 -> 6: something else wrote Memory between the page load and this add.
        return Response.json(
          { item: item("memory-added", "Added by hand"), rendered_bytes: 64, rendered_limit_bytes: 16384, revision: 6 },
          { status: 201 },
        );
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <MemoryPageHarness />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const buttonByText = (text: string) =>
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text);
    await act(async () => buttonByText("Add")?.click());
    const category = document.querySelector<HTMLSelectElement>("#memory-add-category");
    const text = document.querySelector<HTMLTextAreaElement>("#memory-add-content");
    if (!category || !text) throw new Error("missing add form");
    await act(async () => {
      for (const option of category.querySelectorAll("option")) option.selected = option.value === "topics";
      category.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    await act(async () => setTextareaValue(text, "Added by hand"));
    await act(async () => {
      buttonByText("Save")?.click();
      for (let tick = 0; tick < 200 && gets < 2; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(gets).toBe(2);
    expect(container.textContent).toContain("Saved from a chat");
    expect(container.textContent).toContain("Added by hand");
    expect(container.textContent).toContain("Memory added.");
  });

  test("shows an empty account with the empty state and no row actions", async () => {
    setupDom();
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory/refresh-settings") && method === "GET") return refreshSettingsResponse();
      if (url.endsWith("/memory") && method === "GET") {
        return new Response(
          JSON.stringify({
            items: [],
            rendered_bytes: 0,
            rendered_limit_bytes: 16384,
            admission_tokens: 0,
            admission_limit_tokens: 20000,
            admission_token_limit: 20000,
            token_estimator: "utf8_bytes_div_2_v1",
            revision: 0,
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <MemoryPageHarness />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("No saved Memory yet");
    // The three real ways an item appears are named, since nothing here creates one by hand.
    expect(container.textContent).toContain("when you ask it to remember something in a chat");
    expect(container.querySelector('button[aria-label^="Edit this"]')).toBeNull();
    expect(container.querySelector('button[aria-label^="Delete this"]')).toBeNull();
  });

  test("sends aggregate revision and reloads the latest Memory after a conflict", async () => {
    setupDom();
    let listCalls = 0;
    let sentIfMatch = "";
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory/refresh-settings") && method === "GET") return refreshSettingsResponse();
      if (url.endsWith("/memory") && method === "GET") {
        listCalls += 1;
        // A real reload is not instant. Without this delay an editor that unmounts while `loading`
        // is true remounts before the assertions run, and the regression hides.
        if (listCalls > 1) await new Promise((resolve) => setTimeout(resolve, 60));
        const item = {
          ...baseItems[0],
          content: listCalls === 1 ? "Keep answers concise" : "Latest server value",
          revision: listCalls === 1 ? 1 : 2,
        };
        return Response.json({
          items: [item],
          rendered_bytes: 80,
          rendered_limit_bytes: 40000,
          admission_tokens: 40,
          admission_limit_tokens: 20000,
          admission_token_limit: 20000,
          token_estimator: "utf8_bytes_div_2_v1",
          revision: listCalls === 1 ? 5 : 6,
        });
      }
      if (url.endsWith("/memory/memory-preference") && method === "PATCH") {
        sentIfMatch = new Headers(init?.headers).get("If-Match") ?? "";
        return Response.json({ code: "memory_revision_conflict", current_revision: 6 }, { status: 412 });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <MemoryPageHarness />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Edit this preferences memory"]')?.click(),
    );
    const editor = document.querySelector<HTMLTextAreaElement>("#memory-edit-memory-preference");
    if (!editor) throw new Error("missing memory editor");
    await act(async () => setTextareaValue(editor, "My local edit"));
    const save = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Save",
    );
    // Assert WHILE the conflict reload is still in flight. A reload that blanks the list for a
    // spinner unmounts the row editor and silently replaces the user's draft — the regression this
    // guards. The reload above takes 60ms; look at 20ms.
    await act(async () => {
      save?.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const editorInFlight = document.querySelector<HTMLTextAreaElement>("#memory-edit-memory-preference");
    expect(editorInFlight?.value).toBe("My local edit");
    expect(container.textContent).not.toContain("Loading Memory…");

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(sentIfMatch).toBe("5");
    expect(listCalls).toBe(2);
    expect(container.textContent).toContain("Latest server value");
    // The editor must survive the conflict reload with the draft and the error intact —
    // the copy promises "Your changes are still here".
    const editorAfterConflict = document.querySelector<HTMLTextAreaElement>("#memory-edit-memory-preference");
    expect(editorAfterConflict?.value).toBe("My local edit");
    expect(container.textContent).toContain("Memory changed elsewhere");
  });

  test("optimistically toggles daily refresh and rolls back on a failed save", async () => {
    setupDom();
    globalThis.fetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.endsWith("/memory/refresh-settings") && method === "GET") return refreshSettingsResponse();
      if (url.endsWith("/memory/refresh-settings") && method === "PATCH") {
        return Response.json({ code: "failed" }, { status: 400 });
      }
      if (url.endsWith("/memory") && method === "GET") {
        return Response.json({
          items: [],
          rendered_bytes: 0,
          rendered_limit_bytes: 40000,
          admission_tokens: 0,
          admission_limit_tokens: 20000,
          revision: 0,
        });
      }
      throw new Error(`unexpected request: ${method} ${url}`);
    }) as typeof fetch;

    await act(async () => {
      root?.render(
        <MemoryRouter>
          <MemoryPageHarness />
        </MemoryRouter>,
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const refreshSwitch = container.querySelector<HTMLButtonElement>('button[aria-label="Daily refresh"]');
    await act(async () => {
      refreshSwitch?.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(
      container.querySelector<HTMLButtonElement>('button[aria-label="Daily refresh"]')?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(container.textContent).toContain("We couldn't change daily refresh. Try again.");
  });
});
