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

const team = [
  { id: "roman", name: "Roman Kovalenko", email: "roman@acme.io", avatarUrl: null, jobTitle: "CEO", isTalent: false },
  { id: "olena", name: "Olena Shevchenko", email: null, avatarUrl: null, jobTitle: null, isTalent: false },
];
const listChatPeople = mock(async () => team);
let createDmResult: () => Promise<{ chat: { id: string } }> = async () => ({ chat: { id: "dm-roman" } });
const createDm = mock((_userId: string) => createDmResult());
const navigate = mock((_path: string) => {});
const toastError = mock((_message: string) => {});
mock.module("@/api/chats", () => ({ listChatPeople, listGroupPeople: listChatPeople, createDm }));
mock.module("sonner", () => ({ toast: { error: toastError, success: () => {} } }));
// The reader's current place; a test moves it to stand for a click elsewhere while a chat is opening.
let locationKey = "start";
mock.module("react-router-dom", () => ({ useNavigate: () => navigate, useLocation: () => ({ key: locationKey }) }));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: { name: string }) => <i data-avatar={name} />,
}));
mock.module("@/components/ui", () => ({
  SidebarMenuSubItem: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
  SidebarMenuSubButton: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

const { SidebarPeopleResults, useSidebarPeople } = await import("./sidebar-people-results");
const { ApiError } = await import("@/api/client");

function Harness({
  query,
  enabled = true,
  excludeIds,
  onOpened = () => {},
  heading,
}: {
  query: string;
  enabled?: boolean;
  excludeIds?: string[];
  onOpened?: () => void;
  heading?: boolean;
}) {
  const people = useSidebarPeople(query, enabled, excludeIds);
  return (
    <ul>
      <SidebarPeopleResults {...people} onOpened={onOpened} {...(heading === undefined ? {} : { heading })} />
    </ul>
  );
}

let root: Root | undefined;
let container: HTMLDivElement;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const render = async (node: ReactNode) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
    await flush();
  });
};
const personButtons = () =>
  Array.from(container.querySelectorAll("button")).filter((b) => b.getAttribute("aria-label")?.startsWith("Message "));
const click = async (button: Element | undefined) => {
  if (!button) throw Error("Missing button");
  await act(async () => {
    (button as HTMLButtonElement).click();
    await flush();
  });
};

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  createDmResult = async () => ({ chat: { id: "dm-roman" } });
  locationKey = "start";
  for (const fn of [listChatPeople, createDm, navigate, toastError]) fn.mockClear();
});

test("a search lists the matching teammates under People", async () => {
  await render(<Harness query="rom" />);
  expect(listChatPeople).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("People");
  expect(personButtons().map((b) => b.getAttribute("aria-label"))).toEqual(["Message Roman Kovalenko"]);
  expect(container.textContent).toContain("CEO");
});

test("inside Direct messages the rows drop the People label", async () => {
  await render(<Harness query="rom" heading={false} />);
  expect(container.textContent).not.toContain("People");
  expect(personButtons().map((b) => b.getAttribute("aria-label"))).toEqual(["Message Roman Kovalenko"]);
});

test("tapping a teammate opens the direct chat with them and closes the menu", async () => {
  const onOpened = mock(() => {});
  await render(<Harness query="roman" onOpened={onOpened} />);
  await click(personButtons()[0]);
  expect(createDm).toHaveBeenCalledWith("roman");
  expect(navigate).toHaveBeenCalledWith("/chats/dm-roman");
  expect(onOpened).toHaveBeenCalledTimes(1);
  expect(toastError).not.toHaveBeenCalled();
});

test("a failed open says so and stays put", async () => {
  createDmResult = async () => {
    throw new Error("network");
  };
  const onOpened = mock(() => {});
  await render(<Harness query="roman" onOpened={onOpened} />);
  await click(personButtons()[0]);
  expect(toastError).toHaveBeenCalledWith("Couldn’t open the chat. Try again.");
  expect(navigate).not.toHaveBeenCalled();
  expect(onOpened).not.toHaveBeenCalled();
  expect(personButtons()[0]?.hasAttribute("disabled")).toBe(false);
});

test("a refusal the server explains is shown in its own words", async () => {
  createDmResult = async () => {
    throw new ApiError({ status: 403, body: { error: "You are no longer a member of this team" } });
  };
  await render(<Harness query="roman" />);
  await click(personButtons()[0]);
  expect(toastError).toHaveBeenCalledWith("You are no longer a member of this team");
  expect(navigate).not.toHaveBeenCalled();
});

test("moving elsewhere while the chat opens keeps the newer choice", async () => {
  let finish: (value: { chat: { id: string } }) => void = () => {};
  createDmResult = () => new Promise((resolve) => (finish = resolve));
  const onOpened = mock(() => {});
  await render(<Harness query="roman" onOpened={onOpened} />);
  await click(personButtons()[0]);
  locationKey = "elsewhere";
  await act(async () => {
    root?.render(<Harness query="roman" onOpened={onOpened} />);
    await flush();
  });
  await act(async () => {
    finish({ chat: { id: "dm-roman" } });
    await flush();
  });
  expect(navigate).not.toHaveBeenCalled();
  expect(onOpened).not.toHaveBeenCalled();
});

test("going elsewhere and Back again while the chat opens still keeps the reader where they are", async () => {
  let finish: (value: { chat: { id: string } }) => void = () => {};
  createDmResult = () => new Promise((resolve) => (finish = resolve));
  await render(<Harness query="roman" />);
  await click(personButtons()[0]);
  for (const key of ["elsewhere", "start"]) {
    locationKey = key;
    await act(async () => {
      root?.render(<Harness query="roman" />);
      await flush();
    });
  }
  await act(async () => {
    finish({ chat: { id: "dm-roman" } });
    await flush();
  });
  expect(navigate).not.toHaveBeenCalled();
});

test("a list closed while the chat opens navigates nowhere", async () => {
  let finish: (value: { chat: { id: string } }) => void = () => {};
  createDmResult = () => new Promise((resolve) => (finish = resolve));
  await render(<Harness query="roman" />);
  await click(personButtons()[0]);
  await act(async () => root?.unmount());
  await act(async () => {
    finish({ chat: { id: "dm-roman" } });
    await flush();
  });
  expect(navigate).not.toHaveBeenCalled();
});

test("people already listed elsewhere are not repeated", async () => {
  await render(<Harness query="o" excludeIds={["roman"]} />);
  expect(personButtons().map((b) => b.getAttribute("aria-label"))).toEqual(["Message Olena Shevchenko"]);
});

test("with chat off, or no query, there is no People list and no address book request", async () => {
  await render(<Harness query="roman" enabled={false} />);
  expect(personButtons()).toHaveLength(0);
  expect(container.textContent).not.toContain("People");
  await act(async () => root?.unmount());
  container.remove();
  await render(<Harness query="  " />);
  expect(personButtons()).toHaveLength(0);
  expect(listChatPeople).not.toHaveBeenCalled();
});

test("nobody matching shows nothing, so the caller's empty state can speak", async () => {
  await render(<Harness query="zed" />);
  expect(container.textContent).toBe("");
});
