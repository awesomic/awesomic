import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const olena = {
  id: "olena",
  name: "Olena Shevchenko",
  email: null,
  avatarUrl: null,
  jobTitle: "Designer",
  isTalent: false,
};
const listChatPeople = mock(async () => [olena]);
let resolveDm: (value: { chat: { id: string } }) => void = () => {};
const createDm = mock(
  (_userId: string) =>
    new Promise<{ chat: { id: string } }>((resolve) => {
      resolveDm = resolve;
    }),
);
mock.module("@/api/chats", () => ({ listChatPeople, listGroupPeople: listChatPeople, createDm }));
mock.module("sonner", () => ({ toast: { error: () => {}, success: () => {} } }));
mock.module("react-router-dom", () => ({ useNavigate: () => () => {}, useLocation: () => ({ key: "start" }) }));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: { name: string }) => <i data-avatar={name} />,
}));
mock.module("cmdk", () => ({
  // Stand-in for cmdk's scorer: any score above zero keeps a row, so only the filter's floor is under test.
  defaultFilter: (value: string, text: string) => (value.toLowerCase().includes(text.toLowerCase()) ? 1 : 0),
}));
mock.module("@/components/ui", () => ({
  Command: () => null,
  CommandInput: () => null,
  CommandList: () => null,
  CommandEmpty: () => null,
  Button: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  CommandGroup: ({ heading, children }: { heading?: string; children?: ReactNode }) => (
    <section data-heading={heading}>{children}</section>
  ),
  CommandItem: ({
    children,
    onSelect,
    disabled,
    keywords,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
    keywords?: string[];
  }) => (
    <button type="button" disabled={disabled} data-keywords={keywords?.join(" ")} onClick={onSelect}>
      {children}
    </button>
  ),
  SidebarMenuSubItem: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
  SidebarMenuSubButton: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

const { PEOPLE_ROW, PeopleCommandGroup, peopleAwareFilter } = await import("./people-command-group");

let root: Root | undefined;
let container: HTMLDivElement;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const render = async (node: ReactNode) => {
  if (!root) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  await act(async () => {
    root?.render(node);
    await flush();
  });
};
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  listChatPeople.mockClear();
  createDm.mockClear();
  pickedPeople.mockClear();
  openedChats.mockClear();
});

const pickedPeople = mock((_person: unknown) => {});
const openedChats = mock((_chatId: string) => {});
const openChat = (person: unknown) => {
  pickedPeople(person);
  return (chatId: string) => openedChats(chatId);
};

const group = (props: { people?: (typeof olena)[]; state?: "ready" | "loading" | "error"; retry?: () => void }) => ({
  people: props.people ?? [],
  state: props.state ?? "ready",
  retry: props.retry ?? (() => {}),
});

test("picking a teammate opens their chat through openChat and then reports it", async () => {
  const onOpened = mock(() => {});
  await render(<PeopleCommandGroup {...group({ people: [olena] })} onOpened={onOpened} openChat={openChat} />);
  expect(container.textContent).toContain("Olena Shevchenko");
  expect(container.textContent).toContain("Designer");
  // The marker peopleAwareFilter looks for, so cmdk never hides a row the address book matched.
  expect(container.querySelector("button")?.getAttribute("data-keywords")).toBe(PEOPLE_ROW);
  await act(async () => {
    container.querySelector("button")?.click();
    await flush();
  });
  // The opener is asked at the pick, before the chat exists, so what the person held then is not lost.
  expect(pickedPeople).toHaveBeenCalledWith(olena);
  expect(openedChats).not.toHaveBeenCalled();
  await act(async () => {
    resolveDm({ chat: { id: "dm-olena" } });
    await flush();
  });
  expect(createDm).toHaveBeenCalledWith("olena");
  expect(openedChats).toHaveBeenCalledWith("dm-olena");
  expect(onOpened).toHaveBeenCalledTimes(1);
});

test("a matched teammate keeps a positive score whatever cmdk's ordered-letters match says", () => {
  const keywords = [PEOPLE_ROW];
  expect(peopleAwareFilter("Zoë Brown z.brown@x.com 7f3a", "brown zoe", keywords)).toBeGreaterThan(0);
  expect(peopleAwareFilter("Zoë Brown z.brown@x.com 7f3a", "zoe ", keywords)).toBeGreaterThan(0);
  expect(peopleAwareFilter("New chat", "zzzxq", [])).toBe(0);
});

test("an open in flight survives the list losing its matches", async () => {
  await render(<PeopleCommandGroup {...group({ people: [olena] })} onOpened={() => {}} openChat={openChat} />);
  await act(async () => {
    container.querySelector("button")?.click();
    await flush();
  });
  await render(<PeopleCommandGroup {...group({ people: [] })} onOpened={() => {}} openChat={openChat} />);
  await act(async () => {
    resolveDm({ chat: { id: "dm-olena" } });
    await flush();
  });
  expect(openedChats).toHaveBeenCalledWith("dm-olena");
});

test("a failed address book offers a retry instead of looking empty", async () => {
  const retry = mock(() => {});
  await render(<PeopleCommandGroup {...group({ state: "error", retry })} onOpened={() => {}} />);
  const button = container.querySelector("button");
  expect(button?.textContent).toContain("Try again");
  await act(async () => button?.click());
  expect(retry).toHaveBeenCalledTimes(1);
});
