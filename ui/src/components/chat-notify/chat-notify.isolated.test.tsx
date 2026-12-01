import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

let enabled = true,
  mobile = false,
  fail = false,
  loadFail = false;
const calls: { chatId: string; level: string }[] = [];
let resets = 0;
let defaults: string[] = [];
mock.module("@/stores/auth-store", () => ({ useAuthStore: () => enabled }));
mock.module("@/lib/chat-v1", () => ({ isChatV1Enabled: () => enabled }));
mock.module("sonner", () => ({ toast: { error: () => {} } }));
mock.module("react-router-dom", () => ({ Link: ({ to, children }: any) => <a href={to}>{children}</a> }));
mock.module("@/api/chat-notifications", () => ({
  chatNotificationsApi: {
    get: async () => {
      if (loadFail) throw Error("load failed");
      return { level: "all", isDefault: true, defaultLevel: "all" };
    },
    set: async (chatId: string, level: string) => {
      calls.push({ chatId, level });
      if (fail) throw Error("offline");
      return { level, isDefault: false, defaultLevel: "all" };
    },
    presence: async () => ({ ok: true }),
    settings: async () => ({
      chatPushDefault: "all",
      changedChats: [{ id: "chat", title: "Launch", kind: "group_chat", level: "off" }],
    }),
    setDefault: async (level: string) => {
      defaults.push(level);
      return { chatPushDefault: level };
    },
    reset: async () => {
      resets++;
    },
  },
}));
const Box = ({ children }: any) => <div>{children}</div>;
mock.module("@/components/ui", () => ({
  useIsMobile: () => mobile,
  Button: ({ children, variant, size, ...props }: any) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  CommandGroup: Box,
  CommandItem: ({ children, onSelect, disabled, ...props }: any) => (
    <button type="button" {...props} disabled={disabled} onClick={onSelect}>
      {children}
    </button>
  ),
  Select: ({ children, onValueChange, ...props }: any) => (
    <div {...props} data-select onClick={() => onValueChange("mentions")}>
      {children}
    </div>
  ),
  SelectTrigger: ({ children, ...props }: any) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  SelectValue: () => null,
  SelectContent: Box,
  SelectItem: Box,
}));
mock.module("@/components/shared/responsive-command-picker", () => ({
  ResponsiveCommandPicker: ({ mobile, trigger, children }: any) => (
    <div data-surface={mobile ? "sheet" : "popover"}>
      {trigger}
      {children()}
    </div>
  ),
}));
const { ChatNotifyMenu } = await import("./ChatNotifyMenu");
const { ChatNotificationSettings } = await import("./ChatNotificationSettings");
let root: Root;
let container: HTMLDivElement;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
async function render(node: ReactNode) {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    CustomEvent: window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  document.hasFocus = () => false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(node);
    await flush();
  });
}
const click = async (text: string) => {
  const b = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
  if (!b) throw Error("Missing " + text);
  await act(async () => {
    b.click();
    await flush();
  });
};
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  enabled = true;
  mobile = false;
  fail = false;
  loadFail = false;
  calls.length = 0;
  defaults = [];
  resets = 0;
});
test("group level menu exposes descriptions and selected check", async () => {
  await render(<ChatNotifyMenu chatId="group" kind="group_chat" />);
  expect(container.textContent).toContain("All new messages");
  expect(container.textContent).toContain("Mentions only");
  expect(container.textContent).toContain("No push notifications, including @mentions");
  expect(container.textContent).toContain("Default for groups: All");
  expect(container.querySelector("[data-surface]")?.getAttribute("data-surface")).toBe("popover");
  expect(container.querySelector("button[aria-label]")?.getAttribute("aria-label")).toBe(
    "Chat notifications: All new messages",
  );
  expect(container.querySelector("button[aria-selected=true]")?.textContent).toContain("All new messages");
  await click("Off");
  expect(calls).toEqual([{ chatId: "group", level: "off" }]);
});
test("load failure exposes retry and recovers accessible current level", async () => {
  loadFail = true;
  await render(<ChatNotifyMenu chatId="group" kind="group_chat" />);
  const retry = container.querySelector<HTMLButtonElement>("button[aria-label='Chat notifications: Retry loading']");
  expect(retry?.disabled).toBe(false);
  loadFail = false;
  await act(async () => {
    retry?.click();
    await flush();
  });
  expect(container.querySelector("button[aria-label]")?.getAttribute("aria-label")).toBe(
    "Chat notifications: All new messages",
  );
});
test("DM hides Mentions only and group default hint", async () => {
  await render(<ChatNotifyMenu chatId="dm" kind="dm" />);
  expect(container.textContent).not.toContain("Mentions only");
  expect(container.textContent).not.toContain("Default for groups");
  await click("Off");
  expect(calls[0]?.level).toBe("off");
});
test("phone uses existing sheet surface", async () => {
  mobile = true;
  await render(<ChatNotifyMenu chatId="group" kind="group_chat" />);
  expect(container.querySelector("[data-surface]")?.getAttribute("data-surface")).toBe("sheet");
});
test("save failure restores level and remains retryable", async () => {
  fail = true;
  await render(<ChatNotifyMenu chatId="group" kind="group_chat" />);
  await click("Off");
  expect(container.textContent).toContain("Using default");
  fail = false;
  await click("Off");
  expect(calls).toHaveLength(2);
  expect(container.textContent).not.toContain("Using default");
});
test("settings reuses existing block with changed chat reset and default save", async () => {
  await render(<ChatNotificationSettings />);
  expect(container.textContent).toContain("Launch");
  await click("Reset all");
  expect(resets).toBe(1);
  expect(container.textContent).not.toContain("Launch");
  await act(async () => {
    container.querySelector<HTMLElement>("[data-select]")?.click();
    await flush();
  });
  expect(defaults).toEqual(["mentions"]);
});
test("flag off leaves notifications UI absent", async () => {
  enabled = false;
  await render(
    <>
      <ChatNotifyMenu chatId="group" kind="group_chat" />
      <ChatNotificationSettings />
    </>,
  );
  expect(container.textContent).toBe("");
  expect(container.querySelector("button")).toBeNull();
});
