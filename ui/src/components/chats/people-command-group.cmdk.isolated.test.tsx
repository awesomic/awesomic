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
  Event: window.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
(window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
Object.defineProperty(window.document, "activeElement", { get: () => window.document.body, configurable: true });

// The real cmdk, with the ui barrel reduced to thin wrappers around it.
const cmdk = await import("cmdk");
const { Command: CommandRoot } = cmdk;
const people = ["olena", "olga", "oleksandr", "oksana", "olha", "orest", "ostap", "oleh", "olena sh"].map(
  (name, index) => ({
    id: `id-${index}`,
    name: name === "olena sh" ? "Olena Shevchenko" : `${name[0]?.toUpperCase()}${name.slice(1)} Person`,
    email: null,
    avatarUrl: null,
    jobTitle: "Designer",
    isTalent: false,
  }),
);
const listChatPeople = mock(async () => people);
mock.module("@/api/chats", () => ({
  listChatPeople,
  listGroupPeople: listChatPeople,
  createDm: async () => ({ chat: { id: "dm" } }),
}));
mock.module("sonner", () => ({ toast: { error: () => {}, success: () => {} } }));
mock.module("react-router-dom", () => ({ useNavigate: () => () => {}, useLocation: () => ({ key: "start" }) }));
mock.module("@/components/project/generation-byline", () => ({ ChatPersonAvatar: () => <i /> }));
mock.module("@/components/ui", () => ({
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  Command: CommandRoot,
  CommandInput: CommandRoot.Input,
  CommandList: CommandRoot.List,
  CommandGroup: CommandRoot.Group,
  CommandItem: CommandRoot.Item,
  CommandEmpty: CommandRoot.Empty,
  SidebarMenuSubItem: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
  SidebarMenuSubButton: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

const { PaletteCommand } = await import("./people-command-group");

let root: Root | undefined;
let container: HTMLDivElement;
const settle = async () => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
};
const type = async (text: string) => {
  const input = container.querySelector("input") as HTMLInputElement;
  // linkedom does not turn a dispatched input event into React's onChange, so call the handler React holds.
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps"));
  const props = (input as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey ?? ""];
  await act(async () => {
    input.value = text;
    props?.onChange?.({ target: input, currentTarget: input });
  });
  await settle();
};
const mount = async (enabled = true) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <PaletteCommand enabled={enabled} onOpened={() => {}} placeholder="Search" empty="No results found.">
        <CommandRoot.Group heading="Actions">
          <CommandRoot.Item value="Open settings">Open settings</CommandRoot.Item>
          <CommandRoot.Item value="New chat">New chat</CommandRoot.Item>
        </CommandRoot.Group>
      </PaletteCommand>,
    );
  });
  await settle();
};
const rows = () => Array.from(container.querySelectorAll('[cmdk-item=""]')).map((row) => row.textContent);
const selected = () => container.querySelector('[aria-selected="true"]')?.textContent ?? null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  listChatPeople.mockClear();
});

test("a teammate who first appears when the text narrows down is the highlighted row, so Enter opens them", async () => {
  await mount();
  // Eight "o…" teammates fill the People list; the ninth only shows once the text narrows to her.
  await type("o");
  expect(rows().filter((text) => text?.includes("Person")).length).toBe(8);
  await type("olena sh");
  expect(rows()).toEqual(["Olena ShevchenkoDesigner"]);
  expect(selected()).toBe("Olena ShevchenkoDesigner");
});

test("a teammate the address book matched is never hidden by cmdk's own filter", async () => {
  await mount();
  await type("o");
  await type("shevchenko olena ");
  expect(rows()).toEqual(["Olena ShevchenkoDesigner"]);
  expect(container.querySelector("[cmdk-empty]")).toBeNull();
});

test("the nothing-found line shows once the address book has loaded and nothing matches", async () => {
  await mount();
  await type("zzzxq");
  expect(rows()).toEqual([]);
  expect(container.querySelector("[cmdk-empty]")?.textContent).toBe("No results found.");
});

test("with chat off nothing is loaded and no teammate is listed", async () => {
  await mount(false);
  await type("olena");
  expect(listChatPeople).not.toHaveBeenCalled();
  expect(rows().filter((text) => text?.includes("Designer"))).toEqual([]);
});
