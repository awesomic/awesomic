import { afterEach, expect, jest, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement, type ReactNode, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatDetail, MentionCandidate, Msg } from "../../../api/chat-v1-types";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

let menuCloseRestoresFocus = true;
installStoragePolyfills();
const passthrough = ({ children, ...props }: { children?: ReactNode }) => <div {...props}>{children}</div>;
mock.module("../../ui", () => ({
  Badge: passthrough,
  Button: passthrough,
  Select: passthrough,
  SelectContent: passthrough,
  SelectItem: passthrough,
  SelectTrigger: passthrough,
  SelectValue: passthrough,
  Item: passthrough,
  ItemContent: passthrough,
  ItemMedia: passthrough,
  ItemTitle: passthrough,
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  // "Close" stands in for Radix closing the menu and asking whether focus may return to "+".
  DropdownMenuContent: ({
    children,
    onCloseAutoFocus,
  }: {
    children?: ReactNode;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) => (
    <div>
      {children}
      <button
        type="button"
        data-menu-close
        onClick={() => {
          menuCloseRestoresFocus = true;
          onCloseAutoFocus?.({ preventDefault: () => (menuCloseRestoresFocus = false) });
        }}
      />
    </div>
  ),
  DropdownMenuShortcut: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
  }: {
    children?: ReactNode;
    onSelect?: () => void;
    disabled?: boolean;
  }) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={() => onSelect?.()}>
      {children}
    </button>
  ),
  InputGroup: passthrough,
  InputGroupAddon: passthrough,
  InputGroupTextarea: (props: Record<string, unknown>) => <textarea {...props} />,
  Tooltip: passthrough,
  TooltipTrigger: passthrough,
  TooltipContent: passthrough,
}));
mock.module("../../project/generation-byline", () => ({ ChatPersonAvatar: () => null }));
mock.module("../../project/chat-status-marker", () => ({ ChatProviderLogo: () => null }));
// The composer's microphone control is covered by chat-composer.isolated.test.tsx.
mock.module("../VoicePromptControl", () => ({ VoicePromptControl: () => null }));
mock.module("../ImageAttachmentControl", () => ({
  createImageAttachmentDraft: (file: File) => ({ id: file.name, file, previewUrl: null }),
  PromptAttachmentAtom: () => null,
}));
mock.module("../PromptAttachmentPreviewDialog", () => ({ PromptAttachmentPreviewDialog: () => null }));
mock.module("../../../stores/auth-store", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { featureFlags: { chat_v1: true } } }),
}));
mock.module("../../../hooks/use-teammates", () => ({
  useMentionableTeammates: () => [{ id: "11111111-1111-4111-8111-111111111111", name: "Olivia", avatarUrl: null }],
}));
mock.module("../../../hooks/use-team-model-allowlist", () => ({ useTeamModelAllowlist: () => null }));
let disconnected = false;
let sends = 0,
  runs = 0;
/** Each turn the composer starts, so a test can see which agent ran. */
let turns: unknown[] = [];
const agentRows = async (q: string): Promise<MentionCandidate[]> => [
  {
    kind: "agent",
    provider: q.startsWith("claude") ? "claude" : "codex",
    model: q.startsWith("claude") ? "claude-sonnet-5-5" : "gpt-6.1-sol",
    allowed: true,
  },
];
/** Swappable per test, e.g. to hold the group's opening agent lookup. */
let candidateLookup = agentRows;
mock.module("../../../api/chats", () => ({
  getMentionCandidates: (_id: string, q: string) => candidateLookup(q),
  sendChatMessage: async (_id: string, input: { id: string }) => {
    sends++;
    if (disconnected) throw { status: 403, body: { code: "NOT_CONNECTED" } };
    return { message: { id: input.id } as Msg };
  },
}));
mock.module("../../../api/chat-agent", () => ({
  startChatTurn: async (_chatId: string, input: unknown) => {
    turns.push(input);
    if (++runs === 1) throw Error("quota");
    return { threadId: "thread" };
  },
}));
const { useAssignedMentions } = await import("../../assigned-task/use-assigned-mentions");
const { orderedMentionCandidates } = await import("./ChatMentionMenu");
const { ChatComposer } = await import("./ChatComposer");
const { useAgentDraftStore } = await import("../../../stores/agent-draft-store");
const { deserializeComposerMentions } = await import("../../../lib/chat-mentions");
let root: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
async function mount(node: ReactNode) {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    requestAnimationFrame: (callback: () => void) => {
      callback();
      return 0;
    },
  });
  Object.assign(window.HTMLElement.prototype, { setSelectionRange: () => {} });
  const container = window.document.getElementById("app");
  if (!container) throw Error("Missing app");
  root = createRoot(container);
  await act(async () => root?.render(node));
}
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  candidateLookup = agentRows;
  jest.useRealTimers();
});

test("assigned @agent transfer preserves a previously picked Human mention", async () => {
  let mentions: ReturnType<typeof useAssignedMentions> | undefined;
  function Harness() {
    const [value, setValue] = useState("");
    mentions = useAssignedMentions({ value, setValue, taskId: "task-transfer", onAgent: () => {} });
    return null;
  }
  await mount(<Harness />);
  await act(async () => mentions?.onChange("@Oli"));
  const pick = (candidate: MentionCandidate) =>
    (mentions?.node as ReactElement<{ onSelect: (row: MentionCandidate) => void }>).props.onSelect(candidate);
  await act(async () =>
    pick({ kind: "person", id: "11111111-1111-4111-8111-111111111111", name: "Olivia", avatarUrl: null }),
  );
  await act(async () => mentions?.onChange("@Olivia ask @codex"));
  await act(async () => pick({ kind: "agent", provider: "codex", model: "gpt-6.1-sol", allowed: true }));
  const restored = deserializeComposerMentions(useAgentDraftStore.getState().readDraft("task-transfer"));
  expect(restored.text).toBe("@Olivia ask");
  expect(restored.mentions).toMatchObject([
    { kind: "person", id: "11111111-1111-4111-8111-111111111111", name: "Olivia" },
  ]);
});

function reactProps(element: Element): Record<string, (event: unknown) => void> {
  const key = Object.keys(element).find((key) => key.startsWith("__reactProps$"));
  if (!key) throw Error("React props missing");
  const props = (element as unknown as Record<string, Record<string, (event: unknown) => void>>)[key];
  if (!props) throw Error("Missing React props");
  return props;
}
async function type(text: string) {
  const textarea = document.querySelector("textarea");
  if (!textarea) throw Error("Missing textarea");
  await act(async () => reactProps(textarea).onChange?.({ target: { value: text, selectionStart: text.length } }));
  await act(async () => {
    await Bun.sleep(150);
  });
}
async function selectFirst() {
  const option = document.querySelector('[role="option"]');
  if (!option) throw Error("Mention option missing");
  await act(async () => reactProps(option).onMouseDown?.({ preventDefault: () => {} }));
}
async function send() {
  const form = document.querySelector("form");
  if (!form) throw Error("Missing form");
  await act(async () => reactProps(form).onSubmit?.({ preventDefault: () => {} }));
}

test("changing agent after failed admission retries the committed root without a duplicate message", async () => {
  sends = 0;
  runs = 0;
  await mount(<ChatComposer chat={{ id: "group", kind: "group_chat" } as ChatDetail} onSent={() => {}} />);
  await type("hello @codex");
  await selectFirst();
  await send();
  expect(sends).toBe(1);
  expect(runs).toBe(1);
  await type("hello @claude");
  await selectFirst();
  await send();
  expect(sends).toBe(1);
  expect(runs).toBe(2);
});
test("not-connected DM disables the real composer and explains why", async () => {
  disconnected = true;
  sends = 0;
  try {
    await mount(
      <ChatComposer chat={{ id: "dm", kind: "dm", dmPeer: { name: "Olivia" } } as ChatDetail} onSent={() => {}} />,
    );
    await type("Hello Olivia");
    await send();
    expect(sends).toBe(1);
    expect(document.querySelector("textarea")?.disabled).toBe(true);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("You can’t message Olivia anymore");
    await send();
    expect(sends).toBe(1);
  } finally {
    disconnected = false;
  }
});
test("mention ordering, unique IDs, empty groups and disabled reason remain accessible", async () => {
  const mixed: MentionCandidate[] = [
    { kind: "agent", provider: "codex", model: "gpt-6.1-sol", allowed: false, reason: "VIEW_ONLY" },
    { kind: "person", id: "person", name: "Olivia", avatarUrl: null },
  ];
  expect(orderedMentionCandidates(mixed).map((c) => c.kind)).toEqual(["person", "agent"]);
  const scroll = mock(() => {});
  let mentionA: ReturnType<typeof useAssignedMentions> | undefined;
  let mentionB: ReturnType<typeof useAssignedMentions> | undefined;
  function Harness() {
    const [a, setA] = useState("");
    const [b, setB] = useState("");
    mentionA = useAssignedMentions({
      value: a,
      setValue: setA,
      taskId: "readonly",
      onAgent: () => {
        throw Error("Must not select");
      },
      canRunAgents: false,
      projectName: "Launch project",
    });
    mentionB = useAssignedMentions({ value: b, setValue: setB });
    return (
      <>
        <textarea {...mentionA.ariaProps} />
        <textarea {...mentionB.ariaProps} />
        {mentionA.node}
        {mentionB.node}
      </>
    );
  }
  await mount(<Harness />);
  HTMLElement.prototype.scrollIntoView = scroll;
  await act(async () => {
    mentionA?.onChange("@");
    mentionB?.onChange("@");
  });
  const boxes = Array.from(document.querySelectorAll('[role="combobox"]'));
  expect(boxes[0]?.getAttribute("aria-controls")).not.toBe(boxes[1]?.getAttribute("aria-controls"));
  for (const box of boxes) {
    expect(box.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(box.getAttribute("aria-activedescendant") ?? "")).not.toBeNull();
  }
  const disabled = document.querySelector('[aria-disabled="true"]');
  expect(disabled).not.toBeNull();
  expect(document.getElementById(disabled?.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
    "You need edit access in Launch project",
  );
  const second = document.getElementById(boxes[1]?.getAttribute("aria-controls") ?? "");
  expect(second?.textContent).not.toContain("Agents");
  expect(scroll).toHaveBeenCalled();
  await act(async () => {
    mentionA?.onKey("ArrowDown");
  });
  await act(async () => {
    mentionA?.onKey("Enter");
  });
});

test("Say hi fills an empty draft once per request and never overwrites typed words", async () => {
  const greeting = (id: number) => (
    <ChatComposer
      chat={{ id: "dm-hi", kind: "dm", dmPeer: { name: "Olivia" } } as ChatDetail}
      onSent={() => {}}
      prefill={{ id, text: "Hi 👋" }}
    />
  );
  await mount(greeting(1));
  expect(document.querySelector("textarea")?.value).toBe("Hi 👋");
  await type("Something else");
  await act(async () => root?.render(greeting(2)));
  expect(document.querySelector("textarea")?.value).toBe("Something else");
});
test("the + menu returns focus on Escape and keeps it with the picked action", async () => {
  await mount(<ChatComposer chat={{ id: "group-menu", kind: "group_chat" } as ChatDetail} onSent={() => {}} />);
  const close = async () => {
    const button = document.querySelector("[data-menu-close]");
    if (!button) throw Error("Missing menu close");
    await act(async () => reactProps(button).onClick?.({}));
  };
  await close();
  expect(menuCloseRestoresFocus).toBe(true);
  const mention = [...document.querySelectorAll('[role="menuitem"]')].find((item) =>
    item.textContent?.includes("Mention"),
  );
  if (!mention) throw Error("Missing Mention item");
  await act(async () => reactProps(mention).onClick?.({}));
  await close();
  expect(menuCloseRestoresFocus).toBe(false);
  await close();
  expect(menuCloseRestoresFocus).toBe(true);
});

function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const openingAgent = { model: "gpt-6.1-sol", effort: "xhigh" } as const;
const codexRow: MentionCandidate = { kind: "agent", provider: "codex", model: "gpt-6.1-sol", allowed: true };
const groupWithAgent = { id: "group-agent", kind: "group_chat", project: { id: "p", name: "Launch" } } as ChatDetail;
function freshCounts() {
  sends = 0;
  // Past the first run, which the admission-retry test makes fail.
  runs = 1;
  turns = [];
}
async function pressEnter() {
  const textarea = document.querySelector("textarea");
  if (!textarea) throw Error("Missing textarea");
  Object.assign(window, { matchMedia: () => ({ matches: true }) });
  await act(async () =>
    reactProps(textarea).onKeyDown?.({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => {},
    }),
  );
}
function sendButton(): Element {
  const button = document.querySelector('[type="submit"]');
  if (!button) throw Error("Missing Send");
  return button;
}
const isDisabled = (element: Element) => Boolean((reactProps(element) as unknown as { disabled?: boolean }).disabled);
async function click(label: string) {
  const button = [...document.querySelectorAll('[type="button"]')].find((row) => row.textContent === label);
  if (!button) throw Error(`Missing ${label}`);
  await act(async () => reactProps(button).onClick?.({}));
}
const draftText = () => document.querySelector("textarea")?.value;
const alertText = () => document.querySelector('[role="alert"]')?.textContent ?? "";

test("a group opening with an agent holds Enter and Send until the agent loads, then runs it once", async () => {
  freshCounts();
  const lookup = deferred<MentionCandidate[]>();
  candidateLookup = () => lookup.promise;
  await mount(<ChatComposer chat={groupWithAgent} initialAgent={openingAgent} onSent={() => {}} />);
  await type("Plan the launch");
  expect(document.querySelector("[data-agent-chip-loading]")?.textContent).toContain("Loading agent");
  expect(isDisabled(sendButton())).toBe(true);
  await pressEnter();
  await send();
  expect(sends).toBe(0);
  expect(draftText()).toBe("Plan the launch");
  await act(async () => lookup.resolve([codexRow]));
  expect(document.querySelector("[data-agent-chip-loading]")).toBeNull();
  expect(document.querySelector("[data-agent-chip]")).not.toBeNull();
  expect(isDisabled(sendButton())).toBe(false);
  await pressEnter();
  expect(sends).toBe(1);
  expect(turns).toEqual([{ provider: "codex", model: "gpt-6.1-sol", effort: "xhigh", messageId: expect.any(String) }]);
  expect(draftText()).toBe("");
});
test("a failed opening agent keeps the draft until the person chooses to send without it", async () => {
  freshCounts();
  candidateLookup = async () => {
    throw Error("offline");
  };
  await mount(<ChatComposer chat={groupWithAgent} initialAgent={openingAgent} onSent={() => {}} />);
  await type("Plan the launch");
  expect(alertText()).toContain("Could not load the agent for this group.");
  expect(isDisabled(sendButton())).toBe(true);
  await pressEnter();
  await send();
  expect(sends).toBe(0);
  expect(draftText()).toBe("Plan the launch");
  await click("Send without agent");
  expect(sends).toBe(1);
  expect(turns).toEqual([]);
  expect(draftText()).toBe("");
  expect(alertText()).toBe("");
});
test("an unavailable opening agent asks for a pick, and the picked agent runs", async () => {
  freshCounts();
  let calls = 0;
  candidateLookup = async (q) =>
    ++calls === 1 ? [{ ...codexRow, allowed: false, reason: "MODEL_NOT_ALLOWED" }] : agentRows(q);
  await mount(<ChatComposer chat={groupWithAgent} initialAgent={openingAgent} onSent={() => {}} />);
  await type("Plan the launch");
  expect(alertText()).toContain("The agent picked for this group is not available.");
  await pressEnter();
  expect(sends).toBe(0);
  await click("Pick agent");
  await type("Plan the launch @claude");
  await selectFirst();
  expect(alertText()).toBe("");
  await pressEnter();
  expect(sends).toBe(1);
  expect(turns).toEqual([
    { provider: "claude", model: "claude-sonnet-5-5", effort: "high", messageId: expect.any(String) },
  ]);
});
test("an agent picked by hand while the opening one loads is the one that runs", async () => {
  freshCounts();
  const lookup = deferred<MentionCandidate[]>();
  candidateLookup = (q) => (q === "" ? lookup.promise : agentRows(q));
  await mount(<ChatComposer chat={groupWithAgent} initialAgent={openingAgent} onSent={() => {}} />);
  await type("Plan the launch @claude");
  await selectFirst();
  await act(async () => lookup.resolve([codexRow]));
  await pressEnter();
  expect(sends).toBe(1);
  expect(turns).toEqual([
    { provider: "claude", model: "claude-sonnet-5-5", effort: "high", messageId: expect.any(String) },
  ]);
});
test("an opening agent handed over after the composer opened still holds the first send", async () => {
  freshCounts();
  const lookup = deferred<MentionCandidate[]>();
  candidateLookup = () => lookup.promise;
  let handOver: () => void = () => {};
  // Read in the commit that brings the agent, before any effect could start its lookup.
  let heldOnHandOver: boolean | null = null;
  function Harness() {
    const [agent, setAgent] = useState<typeof openingAgent | undefined>(undefined);
    handOver = () => setAgent(openingAgent);
    useLayoutEffect(() => {
      if (agent) heldOnHandOver = isDisabled(sendButton());
    }, [agent]);
    return <ChatComposer chat={groupWithAgent} initialAgent={agent} onSent={() => {}} />;
  }
  await mount(<Harness />);
  await type("Plan the launch");
  await act(async () => handOver());
  expect(heldOnHandOver).toBe(true);
  await pressEnter();
  await send();
  expect(sends).toBe(0);
  await act(async () => lookup.resolve([codexRow]));
  await pressEnter();
  expect(turns).toEqual([{ provider: "codex", model: "gpt-6.1-sol", effort: "xhigh", messageId: expect.any(String) }]);
});
test("coming back to a chat waits for its opening agent again", async () => {
  freshCounts();
  let lookup = deferred<MentionCandidate[]>();
  candidateLookup = () => lookup.promise;
  let open: (chat: ChatDetail) => void = () => {};
  function Harness() {
    const [chat, setChat] = useState(groupWithAgent);
    open = setChat;
    return (
      <ChatComposer
        chat={chat}
        initialAgent={chat.id === groupWithAgent.id ? openingAgent : undefined}
        onSent={() => {}}
      />
    );
  }
  await mount(<Harness />);
  await act(async () => lookup.resolve([codexRow]));
  expect(document.querySelector("[data-agent-chip]")).not.toBeNull();
  await act(async () => open({ ...groupWithAgent, id: "other-group" }));
  lookup = deferred<MentionCandidate[]>();
  await act(async () => open(groupWithAgent));
  await type("Plan the launch");
  expect(isDisabled(sendButton())).toBe(true);
  await pressEnter();
  expect(sends).toBe(0);
  await act(async () => lookup.resolve([codexRow]));
  await pressEnter();
  expect(sends).toBe(1);
  expect(turns).toHaveLength(1);
});
test("a lookup that never answers stops holding Send after the timeout", async () => {
  freshCounts();
  jest.useFakeTimers();
  candidateLookup = () => new Promise<MentionCandidate[]>(() => {});
  await mount(<ChatComposer chat={groupWithAgent} initialAgent={openingAgent} onSent={() => {}} />);
  await act(async () => jest.advanceTimersByTime(10_000));
  expect(alertText()).toContain("taking too long");
  expect(document.querySelector("[data-agent-chip-loading]")).toBeNull();
});
test("leaving the chat drops a late opening agent", async () => {
  freshCounts();
  const lookup = deferred<MentionCandidate[]>();
  candidateLookup = () => lookup.promise;
  let open: (chat: ChatDetail) => void = () => {};
  function Harness() {
    const [chat, setChat] = useState(groupWithAgent);
    open = setChat;
    return (
      <ChatComposer
        chat={chat}
        initialAgent={chat.id === groupWithAgent.id ? openingAgent : undefined}
        onSent={() => {}}
      />
    );
  }
  await mount(<Harness />);
  await act(async () => open({ ...groupWithAgent, id: "other-group" }));
  await act(async () => lookup.resolve([codexRow]));
  expect(document.querySelector("[data-agent-chip]")).toBeNull();
  expect(document.querySelector("[data-agent-chip-loading]")).toBeNull();
  await type("Hi all");
  await pressEnter();
  expect(sends).toBe(1);
  expect(turns).toEqual([]);
});
test("people-only groups and DMs send at once, without an agent lookup", async () => {
  freshCounts();
  let lookups = 0;
  candidateLookup = async (q) => {
    lookups++;
    return agentRows(q);
  };
  await mount(<ChatComposer chat={{ id: "people", kind: "group_chat" } as ChatDetail} onSent={() => {}} />);
  await type("Hi all");
  await pressEnter();
  if (root) await act(async () => root?.unmount());
  await mount(
    <ChatComposer
      chat={{ id: "dm-agent", kind: "dm", dmPeer: { name: "Olivia" } } as ChatDetail}
      initialAgent={openingAgent}
      onSent={() => {}}
    />,
  );
  expect(document.querySelector("[data-agent-chip-loading]")).toBeNull();
  await type("Hi Olivia");
  await pressEnter();
  expect(sends).toBe(2);
  expect(turns).toEqual([]);
  expect(lookups).toBe(0);
});
