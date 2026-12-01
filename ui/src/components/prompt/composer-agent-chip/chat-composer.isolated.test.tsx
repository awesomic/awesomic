import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatDetail, Msg } from "../../../api/chat-v1-types";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import type { PromptComposerEditorHandle } from "../PromptComposerEditor";

installStoragePolyfills();
const passthrough = ({ children, asChild: _asChild, ...props }: { children?: ReactNode; asChild?: boolean }) => (
  <div {...props}>{children}</div>
);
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
  Tooltip: passthrough,
  TooltipTrigger: passthrough,
  TooltipContent: () => null,
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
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
}));
mock.module("../../project/generation-byline", () => ({ ChatPersonAvatar: () => null }));
mock.module("../../project/chat-status-marker", () => ({ ChatProviderLogo: () => null }));
type VoiceProps = {
  composerRef: { current: PromptComposerEditorHandle | null };
  projectId: string | null;
  onTranscriptAtSelection: (text: string, selection: { start: number; end: number }) => void;
  onBusyChange: (busy: boolean) => void;
};
let voice: VoiceProps | null = null;
mock.module("../VoicePromptControl", () => ({
  VoicePromptControl: (props: VoiceProps) => {
    voice = props;
    return <span data-voice />;
  },
}));
mock.module("../ImageAttachmentControl", () => ({
  createImageAttachmentDraft: (file: File) => ({ id: `draft-${file.name}`, file, previewUrl: null }),
  PromptAttachmentAtom: ({ draft, uploadState }: { draft: { id: string }; uploadState?: { status: string } }) => (
    <span data-atom={draft.id} data-state={uploadState?.status ?? ""} />
  ),
}));
mock.module("../PromptAttachmentPreviewDialog", () => ({ PromptAttachmentPreviewDialog: () => null }));
const uploads: { projectId: string; name: string; purpose: string | undefined; privateChatId?: string }[] = [];
mock.module(new URL("../../../lib/upload-file.ts", import.meta.url).pathname, () => ({
  CHAT_ATTACHMENT_UPLOAD_PURPOSE: "chat_attachment",
  uploadFailureTrace: () => null,
  uploadFileToProject: async (
    projectId: string,
    file: File,
    options?: { purpose?: string; privateChatId?: string },
  ) => {
    uploads.push({
      projectId,
      name: file.name,
      purpose: options?.purpose,
      ...(options?.privateChatId ? { privateChatId: options.privateChatId } : {}),
    });
    return { id: `file-${file.name}`, name: file.name, mimeType: "application/pdf" };
  },
}));
const sent: { chatId: string; input: Record<string, unknown> }[] = [];
const runs: { chatId: string; input: Record<string, unknown> }[] = [];
mock.module("../../../api/chats", () => ({
  getMentionCandidates: async () => [],
  sendChatMessage: async (chatId: string, input: Record<string, unknown>) => {
    sent.push({ chatId, input });
    return { message: { id: input.id } as Msg };
  },
}));
mock.module("../../../api/chat-agent", () => ({
  startChatTurn: async (chatId: string, input: Record<string, unknown>) => {
    runs.push({ chatId, input });
    return { threadId: chatId };
  },
}));
const { ChatComposer } = await import("./ChatComposer");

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
  sent.length = 0;
  runs.length = 0;
  uploads.length = 0;
  voice = null;
});
function reactProps(element: Element): Record<string, (event: unknown) => void> {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  if (!key) throw Error("React props missing");
  return (element as unknown as Record<string, Record<string, (event: unknown) => void>>)[key] ?? {};
}
const textarea = () => {
  const element = document.querySelector("textarea");
  if (!element) throw Error("Missing textarea");
  return element;
};
async function type(text: string) {
  await act(async () => reactProps(textarea()).onChange?.({ target: { value: text, selectionStart: text.length } }));
}
async function send() {
  const form = document.querySelector("form");
  if (!form) throw Error("Missing form");
  await act(async () => reactProps(form).onSubmit?.({ preventDefault: () => {} }));
  await act(async () => Bun.sleep(10));
}
const group = {
  id: "group",
  kind: "group_chat",
  project: { id: "project-1", name: "Launch" },
  canEdit: true,
  canRunAgents: true,
} as ChatDetail;

test("sends when crypto.randomUUID is missing (plain-HTTP local origin)", async () => {
  const original = globalThis.crypto;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { getRandomValues: (bytes: Uint8Array) => original.getRandomValues(bytes) },
  });
  try {
    await mount(<ChatComposer chat={group} onSent={() => {}} />);
    await type("hello");
    await send();
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: original });
  }
  expect(sent).toHaveLength(1);
  expect(sent[0]?.input.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(runs).toHaveLength(0);
});

test("voice transcript lands at the caret and Send hides while recording", async () => {
  await mount(<ChatComposer chat={group} onSent={() => {}} />);
  await type("hello world");
  expect(voice?.projectId).toBe("project-1");
  const element = textarea();
  Object.defineProperty(element, "selectionStart", { configurable: true, value: 5 });
  Object.defineProperty(element, "selectionEnd", { configurable: true, value: 5 });
  const selection = voice?.composerRef.current?.getSelection();
  expect(selection).toEqual({ start: 5, end: 5 });
  await act(async () => voice?.onBusyChange(true));
  expect(document.body.textContent).not.toContain("Send");
  await act(async () => voice?.onBusyChange(false));
  await act(async () => voice?.onTranscriptAtSelection("there", selection ?? { start: 0, end: 0 }));
  await send();
  expect(sent[0]?.input.body).toBe("hello there world");
});

const attachItem = () =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((item) =>
    item.textContent?.includes("Attach files"),
  );
test("DM files upload privately into the DM, never into a project", async () => {
  uploads.length = 0;
  sent.length = 0;
  await mount(
    <ChatComposer
      chat={{ id: "dm", kind: "dm", project: null, canEdit: false, dmPeer: { name: "Olivia" } } as ChatDetail}
      onSent={() => {}}
    />,
  );
  expect(attachItem()?.disabled).toBe(false);
  expect(document.querySelector("[data-voice]")).not.toBeNull();
  expect(voice?.projectId).toBeNull();
  const input = document.querySelector('input[type="file"]');
  if (!input) throw Error("Missing file input");
  const file = new File(["%PDF"], "brief.pdf", { type: "application/pdf" });
  await act(async () => reactProps(input).onChange?.({ target: { files: [file], value: "" } }));
  await act(async () => Bun.sleep(10));
  await send();
  expect(uploads).toEqual([{ projectId: "dm", name: "brief.pdf", purpose: undefined, privateChatId: "dm" }]);
  expect(sent[0]).toMatchObject({ chatId: "dm", input: { attachments: [{ fileId: "file-brief.pdf" }] } });
});

test("a group member who cannot edit gets no Attach files item at all, not a Soon one", async () => {
  await mount(<ChatComposer chat={{ ...group, canEdit: false } as ChatDetail} onSent={() => {}} />);
  expect(attachItem()).toBeUndefined();
  expect(document.body.textContent).not.toContain("Soon");
});

test("group files upload as plain project files and ride on the message once uploaded", async () => {
  await mount(<ChatComposer chat={group} onSent={() => {}} />);
  expect(attachItem()?.disabled).toBe(false);
  const input = document.querySelector('input[type="file"]');
  if (!input) throw Error("Missing file input");
  const file = new File(["%PDF"], "brief.pdf", { type: "application/pdf" });
  await act(async () => reactProps(input).onChange?.({ target: { files: [file], value: "" } }));
  await act(async () => Bun.sleep(10));
  expect(document.querySelector('[data-atom="draft-brief.pdf"]')).not.toBeNull();
  await send();
  expect(uploads).toEqual([{ projectId: "project-1", name: "brief.pdf", purpose: undefined }]);
  expect(sent[0]?.input).toMatchObject({ body: "", attachments: [{ fileId: "file-brief.pdf" }] });
  expect(document.querySelector("[data-atom]")).toBeNull();
});

test("a plain reply in an agent thread reaches the thread's agent", async () => {
  await mount(
    <ChatComposer
      chat={{ ...group, id: "thread", kind: "thread", parent: { id: "group", title: "G" } } as ChatDetail}
      onSent={() => {}}
    />,
  );
  await type("thanks, now shorter");
  await send();
  expect(sent[0]?.chatId).toBe("thread");
  expect(runs).toEqual([{ chatId: "thread", input: { messageId: sent[0]?.input.id } }]);
});
