import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AssignedTaskView } from "../../hooks/use-assigned-task-view";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const passthrough = ({ children, asChild: _asChild, ...props }: { children?: ReactNode; asChild?: boolean }) => (
  <div {...props}>{children}</div>
);
mock.module("../ui", () => ({
  Badge: passthrough,
  Button: ({ children, ...props }: { children?: ReactNode }) => <button {...props}>{children}</button>,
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
  ToggleGroup: passthrough,
  ToggleGroupItem: passthrough,
  InputGroup: passthrough,
  InputGroupAddon: passthrough,
  InputGroupTextarea: (props: Record<string, unknown>) => <textarea {...props} />,
  // The composer's "+" menu (Mention, Attach files).
  DropdownMenu: passthrough,
  DropdownMenuTrigger: passthrough,
  DropdownMenuContent: passthrough,
  DropdownMenuShortcut: passthrough,
  DropdownMenuItem: passthrough,
}));
mock.module("../project/generation-byline", () => ({ ChatPersonAvatar: () => null }));
mock.module("../project/chat-status-marker", () => ({ ChatProviderLogo: () => null }));
let voiceProjectId: string | null | undefined;
mock.module("../prompt/VoicePromptControl", () => ({
  VoicePromptControl: (props: { projectId: string | null }) => {
    voiceProjectId = props.projectId;
    return <span data-voice />;
  },
}));
mock.module("../prompt/ImageAttachmentControl", () => ({
  createImageAttachmentDraft: (file: File) => ({ id: file.name, file, previewUrl: null }),
  PromptAttachmentAtom: () => null,
}));
mock.module("../prompt/PromptAttachmentPreviewDialog", () => ({ PromptAttachmentPreviewDialog: () => null }));
mock.module("../../stores/auth-store", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { featureFlags: { chat_v1: true } } }),
}));
const olivia = { id: "11111111-1111-4111-8111-111111111111", name: "Olivia", avatarUrl: null };
mock.module("../../hooks/use-teammates", () => ({ useMentionableTeammates: () => [olivia] }));
mock.module("../../hooks/use-team-model-allowlist", () => ({ useTeamModelAllowlist: () => null }));
const { TaskChatComposer } = await import("./TaskChatComposer");
const { useAgentDraftStore } = await import("../../stores/agent-draft-store");
const { deserializeComposerMentions, serializeComposerMentions } = await import("../../lib/chat-mentions");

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
  Object.assign(window.HTMLElement.prototype, { setSelectionRange: () => {}, focus: () => {} });
  const container = window.document.getElementById("app");
  if (!container) throw Error("Missing app");
  root = createRoot(container);
  await act(async () => root?.render(node));
}
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  voiceProjectId = undefined;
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
  // The mention menu reads its candidates after a short debounce.
  await act(async () => Bun.sleep(150));
}
async function pressEnter() {
  await act(async () =>
    reactProps(textarea()).onKeyDown?.({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: () => {},
    }),
  );
}
async function submit() {
  const form = document.querySelector("form");
  if (!form) throw Error("Missing form");
  await act(async () => reactProps(form).onSubmit?.({ preventDefault: () => {} }));
  await act(async () => Bun.sleep(10));
}
const baseView = {
  composerMode: "message",
  messagePlaceholder: "Message Ana…",
  messageHint: "Ana gets notified. The agent stays out.",
};
type ComposerOverrides = Partial<{
  chatV1: boolean;
  running: boolean;
  onStop: () => void;
  onSendMessage: (text: string) => Promise<boolean>;
  onModelChange: (model: string) => void;
}>;
// The page owns the Message / agent mode; an agent send returns it to "message".
function Harness(overrides: ComposerOverrides) {
  const [mode, setMode] = useState("message");
  const view = { ...baseView, composerMode: mode, setComposerMode: setMode } as unknown as AssignedTaskView;
  return (
    <TaskChatComposer
      chatV1={overrides.chatV1 ?? true}
      view={view}
      taskId="task-1"
      projectId="project-1"
      project={{ name: "Launch", currentUserCanEdit: true }}
      mobile={false}
      disabled={false}
      running={overrides.running ?? false}
      stopping={false}
      onStop={overrides.onStop}
      onModelChange={overrides.onModelChange ?? (() => {})}
      onSendMessage={overrides.onSendMessage ?? (async () => true)}
      agentComposer={
        <button type="button" data-agent-bar onClick={() => setMode("message")}>
          Run
        </button>
      }
    />
  );
}
function composer(overrides: ComposerOverrides = {}) {
  return <Harness {...overrides} />;
}
const button = (label: string) =>
  Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === label || b.getAttribute("aria-label") === label,
  );
async function click(label: string) {
  const target = button(label);
  if (!target) throw Error(`Missing ${label}`);
  await act(async () => reactProps(target).onClick?.({}));
}

test("a plain message is a task note with its mentions serialized; no model chip, no files, voice on", async () => {
  const notes: string[] = [];
  await mount(
    composer({
      onSendMessage: async (text) => {
        notes.push(text);
        return true;
      },
    }),
  );
  expect(textarea().getAttribute("placeholder")).toBe("Message Ana…");
  expect(document.body.textContent).not.toContain("Ask AI");
  expect(document.querySelector('[aria-label="Attach files"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Attach files");
  expect(voiceProjectId).toBe("project-1");
  await type("@Oli");
  await pressEnter();
  await type("@Olivia hi");
  expect(document.body.textContent).not.toContain("Run");
  await submit();
  expect(notes).toEqual([serializeComposerMentions("@Olivia hi", [{ ...olivia, kind: "person" }]).text]);
  expect(notes[0]).not.toBe("@Olivia hi");
  expect(textarea().value).toBe("");
});

test("a failed note keeps the draft", async () => {
  await mount(composer({ onSendMessage: async () => false }));
  await type("hello");
  await submit();
  expect(textarea().value).toBe("hello");
});

test("picking @agent hands the draft and model to the agent composer, and Back returns it", async () => {
  useAgentDraftStore.getState().setDraft("task-1", "");
  const models: string[] = [];
  await mount(composer({ onModelChange: (model) => models.push(model) }));
  await type("make it shorter @codex");
  await pressEnter();
  expect(models).toHaveLength(1);
  expect(deserializeComposerMentions(useAgentDraftStore.getState().readDraft("task-1")).text).toBe("make it shorter");
  expect(document.querySelector("[data-agent-bar]")).not.toBeNull();
  expect(document.querySelector("textarea")).toBeNull();
  await click("Back to message");
  expect(document.querySelector("[data-agent-bar]")).toBeNull();
  expect(textarea().value).toBe("make it shorter");
  expect(useAgentDraftStore.getState().readDraft("task-1")).toBe("");
});

test("a handoff keeps an earlier agent draft, and Back restores both", async () => {
  useAgentDraftStore.getState().setDraft("task-1", "earlier agent words");
  const notes: string[] = [];
  await mount(
    composer({
      onSendMessage: async (text) => {
        notes.push(text);
        return true;
      },
    }),
  );
  await type("@Oli");
  await pressEnter();
  await type("@Olivia check @codex");
  await pressEnter();
  const handed = deserializeComposerMentions(useAgentDraftStore.getState().readDraft("task-1"));
  expect(handed.text).toBe("earlier agent words\n\n@Olivia check");
  await click("Back to message");
  expect(textarea().value).toBe("@Olivia check");
  expect(useAgentDraftStore.getState().readDraft("task-1")).toBe("earlier agent words");
  // The restored mention still goes out as a mention.
  await submit();
  expect(notes).toEqual([serializeComposerMentions("@Olivia check", [{ ...olivia, kind: "person" }]).text]);
  useAgentDraftStore.getState().setDraft("task-1", "");
});

test("the handoff ends on the agent send, not when a run starts or settles", async () => {
  useAgentDraftStore.getState().setDraft("task-1", "");
  await mount(composer());
  await type("ship it @codex");
  await pressEnter();
  await act(async () => root?.render(composer({ running: true })));
  expect(document.querySelector("[data-agent-bar]")).not.toBeNull();
  await act(async () => root?.render(composer({ running: false })));
  expect(document.querySelector("[data-agent-bar]")).not.toBeNull();
  await click("Run");
  expect(document.querySelector("[data-agent-bar]")).toBeNull();
  expect(textarea().value).toBe("");
});

test("while an agent runs a half-typed note stays, is sendable, and Pause is beside Send", async () => {
  const notes: string[] = [];
  let stops = 0;
  const props = {
    onSendMessage: async (text: string) => {
      notes.push(text);
      return true;
    },
    onStop: () => {
      stops++;
    },
  };
  await mount(composer(props));
  expect(button("Pause agent")).toBeUndefined();
  await type("half a thought");
  await act(async () => root?.render(composer({ ...props, running: true })));
  expect(textarea().value).toBe("half a thought");
  expect(document.querySelector("[data-agent-bar]")).toBeNull();
  await click("Pause agent");
  expect(stops).toBe(1);
  await submit();
  expect(notes).toEqual(["half a thought"]);
});

test("chat v1 off keeps main's Message / Ask AI composer", async () => {
  await mount(composer({ chatV1: false }));
  expect(document.body.textContent).toContain("Ask AI");
  expect(document.body.textContent).toContain("Ana gets notified. The agent stays out.");
});
