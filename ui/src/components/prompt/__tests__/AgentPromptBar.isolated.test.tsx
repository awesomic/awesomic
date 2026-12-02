import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  KeyboardEvent,
  ReactNode,
  TextareaHTMLAttributes,
} from "react";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { ContextWindowStats } from "../../../lib/context-window-stats";
import { setVideoStudioEnabledForTests } from "../../../lib/video-studio-availability";
import { useAgentDraftStore } from "../../../stores/agent-draft-store";
import { useComposerAttachmentDraftsStore } from "../../../stores/composer-attachment-drafts-store";
import { useTaskConversationStore } from "../../../stores/task-conversation-store";
import { MAX_PROMPT_ATTACHMENTS } from "../prompt-attachments";

// The legacy video handoff only renders while Video Studio is enabled, which production hides by default.
beforeAll(() => setVideoStudioEnabledForTests(true));
afterAll(() => setVideoStudioEnabledForTests(null));

/** The worker's 409 while the chat's turn is accepted but not started, so it cannot hold a follow-up yet. */
function turnNotStartedConflict(): Error {
  return Object.assign(new Error("agent busy"), { status: 409, body: { code: "IDEMPOTENCY_CONFLICT" } });
}

let chatV1Enabled = false;
mock.module("../../../lib/chat-v1", () => ({ isChatV1Enabled: () => chatV1Enabled }));
// AGENTS.md § Conditional gotchas: bun test does not resolve the `@/*` alias reliably; any
// unmocked `@/...` import in the source's transitive tree cascades into the
// "30+ tests silently drop" failure mode. Stub every `@/...` specifier that
// AgentPromptBar.tsx touches so the SSR render only needs the real React +
// the local relative `./ImageAttachmentControl` / `./ContextWindowStatsButton`
// modules.
const sendMessageCalls: Array<Record<string, unknown>> = [];
const sendMessageOptionsCalls: Array<Record<string, unknown>> = [];
let sendMessageImpl: (input: Record<string, unknown>) => Promise<{
  sessionId: string;
  messageId: string;
  queued: boolean;
}> = () => Promise.reject(new Error("not used in this test"));
// Spread the real module rather than listing what this fixture happens to
// need: agent-session exports 77 names, and a stub that enumerates one of them
// breaks the moment a component imports another (it did — the barrel started
// pulling AGENT_SESSION_COMPACTING_STATUS and the fixture stopped loading).
const realAgentSession = await import("@/api/agent-session");
mock.module("@/api/agent-session", () => ({
  ...realAgentSession,
  sendMessage: (input: Record<string, unknown>, options: Record<string, unknown>) => {
    sendMessageCalls.push(input);
    sendMessageOptionsCalls.push(options);
    return sendMessageImpl(input);
  },
}));
mock.module(new URL("../../../utils/uuid.ts", import.meta.url).pathname, () => ({
  secureUuid: () => "00000000-0000-4000-8000-000000000123",
}));
const listSkillsCalls: Array<Record<string, unknown> | undefined> = [];
let listSkillsResult: { skills: Array<Record<string, unknown>> } = { skills: [] };
const getSkillFilesCalls: Array<{ slug: string; versionId: string | null | undefined }> = [];
let getSkillFilesImpl: (
  slug: string,
  versionId?: string | null,
) => Promise<{
  files: Array<{ path: string; content: string }>;
  entrypoint: string | null;
}> = () => Promise.resolve({ files: [], entrypoint: null });
const realSkills = await import("@/api/skills");
mock.module("@/api/skills", () => ({
  ...realSkills,
  listSkills: (params?: Record<string, unknown>) => {
    listSkillsCalls.push(params);
    return Promise.resolve(listSkillsResult);
  },
  getSkillFiles: (slug: string, versionId?: string | null) => {
    getSkillFilesCalls.push({ slug, versionId });
    return getSkillFilesImpl(slug, versionId);
  },
}));
// The composer loads installed MCP apps for the `/` menu from the same hook.
let availabilityResult: { bindings: unknown[] } = { bindings: [] };
const availabilityCalls: Array<Record<string, unknown> | undefined> = [];
mock.module("@/api/mcp", () => ({
  getMcpAvailability: (params?: Record<string, unknown>) => {
    availabilityCalls.push(params);
    return Promise.resolve(availabilityResult);
  },
}));
mock.module("@/components/task-settings/AgentModelSelector", () => ({
  AgentModelSelector: () => null,
}));
mock.module("@/components/connect/ComposerConnectDialogHost", () => ({
  ComposerConnectDialogHost: () => null,
}));
let uploadFileToProjectImpl: (
  projectId: string,
  file: File,
  options?: { purpose?: "chat_attachment"; signal?: AbortSignal },
) => Promise<{ id: string; name: string; mimeType: string }> = () => Promise.reject(new Error("not used in this test"));
const uploadFileToProjectMock = mock(
  (projectId: string, file: File, options?: { purpose?: "chat_attachment"; signal?: AbortSignal }) =>
    uploadFileToProjectImpl(projectId, file, options),
);
mock.module("@/lib/upload-file", () => ({
  CHAT_ATTACHMENT_UPLOAD_PURPOSE: "chat_attachment",
  uploadFailureTrace: () => null,
  uploadFileToProject: uploadFileToProjectMock,
}));
mock.module(new URL("../../../lib/upload-file.ts", import.meta.url).pathname, () => ({
  CHAT_ATTACHMENT_UPLOAD_PURPOSE: "chat_attachment",
  uploadFailureTrace: () => null,
  uploadFileToProject: uploadFileToProjectMock,
}));
// The mobile picker chain reaches ContextCompactionReceipt, which needs the
// real formatContextTokenCount; keep every other export real and override
// only the visibility gate the tests steer.
const realContextWindowStats = await import(new URL("../../../lib/context-window-stats.ts", import.meta.url).pathname);
mock.module("@/lib/context-window-stats", () => ({
  ...realContextWindowStats,
  shouldShowContextWindowStats: (stats: ContextWindowStats | null | undefined) => stats !== null && stats !== undefined,
}));
const realSkillSlash = await import(new URL("../../../lib/skill-slash.ts", import.meta.url).pathname);
mock.module("@/lib/skill-slash", () => realSkillSlash);
// Minimal UI primitive stubs — Button + Tooltip pieces preserve aria + class
// attributes from the source render so the pause-button assertions stay
// meaningful. The Popover stubs are no-op wrappers because the skill-popover
// path is gated behind selectedSkills.length > 0 and we never reach it here.
// Both the `@/components/ui` (AgentPromptBar) and `../ui` / `../../components/ui`
// (sibling primitives) specifiers must be mocked — bun matches on exact module
// string, not on resolved file path.
const uiPassthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
const uiStubs = {
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button>,
  Input: (props: InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Dialog: uiPassthrough,
  DialogContent: uiPassthrough,
  DialogDescription: uiPassthrough,
  DialogFooter: uiPassthrough,
  DialogHeader: uiPassthrough,
  DialogTitle: uiPassthrough,
  DialogTrigger: uiPassthrough,
  Item: uiPassthrough,
  ItemActions: uiPassthrough,
  ItemContent: uiPassthrough,
  ItemDescription: uiPassthrough,
  ItemMedia: uiPassthrough,
  ItemTitle: uiPassthrough,
  Separator: () => <hr />,
  Badge: uiPassthrough,
  Select: uiPassthrough,
  SelectContent: uiPassthrough,
  SelectItem: uiPassthrough,
  SelectTrigger: uiPassthrough,
  SelectValue: uiPassthrough,
  Avatar: uiPassthrough,
  AvatarFallback: uiPassthrough,
  AvatarImage: () => null,
  Alert: uiPassthrough,
  AlertTitle: uiPassthrough,
  AlertDescription: uiPassthrough,
  Card: uiPassthrough,
  CardContent: uiPassthrough,
  CardHeader: uiPassthrough,
  CardTitle: uiPassthrough,
  Drawer: uiPassthrough,
  DrawerContent: uiPassthrough,
  DrawerHeader: uiPassthrough,
  DrawerTitle: uiPassthrough,
  DrawerTrigger: uiPassthrough,
  DropdownMenu: uiPassthrough,
  DropdownMenuContent: uiPassthrough,
  DropdownMenuItem: uiPassthrough,
  DropdownMenuLabel: uiPassthrough,
  DropdownMenuRadioGroup: uiPassthrough,
  DropdownMenuRadioItem: uiPassthrough,
  DropdownMenuSeparator: uiPassthrough,
  DropdownMenuShortcut: uiPassthrough,
  DropdownMenuTrigger: uiPassthrough,
  Popover: uiPassthrough,
  PopoverAnchor: () => null,
  PopoverContent: uiPassthrough,
  PopoverHeader: uiPassthrough,
  PopoverTitle: uiPassthrough,
  PopoverTrigger: uiPassthrough,
  // The phone settings card: its tabs and searchable pickers render flat, every panel at once.
  Tabs: uiPassthrough,
  TabsContent: uiPassthrough,
  TabsList: uiPassthrough,
  TabsTrigger: uiPassthrough,
  Command: uiPassthrough,
  CommandEmpty: uiPassthrough,
  CommandGroup: uiPassthrough,
  CommandInput: () => null,
  CommandItem: uiPassthrough,
  CommandList: uiPassthrough,
  CommandSeparator: () => null,
  Textarea: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
  Tooltip: uiPassthrough,
  TooltipContent: uiPassthrough,
  TooltipTrigger: ({ children }: { children?: ReactNode; asChild?: boolean }) => <>{children}</>,
  StyleScope: uiPassthrough,
  useIsMobile: () => false,
};
mock.module("@/components/ui", () => uiStubs);
mock.module("../../../components/ui", () => uiStubs);
// Also intercept by index file path so the bun resolver hits the mock when it
// canonicalizes barrel-style aliases through `index.ts`.
mock.module("@/components/ui/index", () => uiStubs);
// A sentinel voice control: it keeps the real control's label so the existing
// assertions still mean something, and marks each mounted instance so a test
// can prove there is exactly one microphone owner.
const voicePromptControlPath = new URL("../VoicePromptControl.tsx", import.meta.url).pathname;
const voiceStub = () => ({
  VoicePromptControl: ({ hideDeviceSelector }: { hideDeviceSelector?: boolean }) => (
    <button
      type="button"
      aria-label="Use voice input"
      data-voice-control="1"
      data-hide-device-selector={hideDeviceSelector ? "1" : "0"}
    />
  ),
});
mock.module(voicePromptControlPath, voiceStub);
mock.module("@/components/prompt/VoicePromptControl", voiceStub);

let mobileViewport = false;
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({
  MOBILE_VIEWPORT_QUERY: "(max-width: 767px)",
  isMobileViewport: () => mobileViewport,
  useMobileViewport: () => mobileViewport,
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
// Spread the real module for the same reason agent-session is spread above: the
// composer's own attachment control imports three more icons, and a stub that
// enumerates one name breaks the moment a component reaches for another.
const realIcons = await import("@/components/icons");
mock.module("@/components/icons", () => ({
  ...realIcons,
  PaperAirplaneIcon: (props: Record<string, unknown>) => <svg {...props} />,
}));
// Lean stubs for the two sibling modules AgentPromptBar imports directly. We
// only need their named exports — the children render to nothing so the pause
// region stays the only interactive surface in the SSR output.
// Specifier resolution for relative mocks goes via the absolute file path —
// the test file lives in __tests__/ and the source's "./" specifier resolves
// to the parent directory, so use the absolute path to be unambiguous.
const imageAttachmentControlPath = new URL("../ImageAttachmentControl.tsx", import.meta.url).pathname;
const contextWindowStatsButtonPath = new URL("../ContextWindowStatsButton.tsx", import.meta.url).pathname;
const useImportPickerPath = new URL("../use-import-picker.ts", import.meta.url).pathname;
const importChipsRowPath = new URL("../ImportChipsRow.tsx", import.meta.url).pathname;
const importMenuPath = new URL("../ImportMenu.tsx", import.meta.url).pathname;
const importsStorePath = new URL("../../../stores/imports-store.ts", import.meta.url).pathname;
const commentChipsRowPath = new URL("../CommentChipsRow.tsx", import.meta.url).pathname;
const commentStorePath = new URL("../../../stores/comment-store.ts", import.meta.url).pathname;
const commentStoreState = {
  staged: {} as Record<string, string[]>,
  clearStagedCalls: [] as string[],
  clearStaged: (taskId: string) => {
    commentStoreState.clearStagedCalls.push(taskId);
    delete commentStoreState.staged[taskId];
  },
};
mock.module(imageAttachmentControlPath, () => ({
  ExploreAttachmentAtom: () => null,
  focusPromptAttachmentPreviewTrigger: (_id: string, fallback: () => void) => fallback(),
  PromptAttachmentAtom: ({
    draft,
    onRemove,
  }: {
    draft: { id: string; file?: File; existing?: { name: string } };
    onRemove: (id: string) => void;
  }) => (
    <span>
      {draft.file?.name ?? draft.existing?.name}
      <button type="button" aria-label="Remove test attachment" onClick={() => onRemove(draft.id)}>
        Remove
      </button>
    </span>
  ),
  ImageAttachmentButton: () => null,
  ImageAttachmentPreview: ({
    drafts,
    uploadStates,
    onDraftsChange,
  }: {
    drafts: Array<{ id: string }>;
    uploadStates?: Record<string, { status: string }>;
    onDraftsChange: (drafts: Array<{ id: string }>) => void;
  }) => (
    <>
      <span
        data-testid="prompt-attachment-count"
        data-upload-status={drafts[0] ? uploadStates?.[drafts[0].id]?.status : undefined}
      >
        {drafts.length}
      </span>
      {drafts[0] && (
        <button type="button" aria-label="Remove test attachment" onClick={() => onDraftsChange([])}>
          Remove
        </button>
      )}
    </>
  ),
  createImageAttachmentDraft: (file: File) => ({
    id: `draft-${file.name}`,
    file,
    previewUrl: `blob:${file.name}`,
    maskFile: null,
  }),
  createExistingFileDraft: (input: {
    id: string;
    fileId: string;
    name: string;
    mimeType: string | null;
    isImage: boolean;
  }) => ({
    id: input.id,
    previewUrl: null,
    existing: { fileId: input.fileId, name: input.name, mimeType: input.mimeType, isImage: input.isImage },
  }),
  getClipboardImageFile: () => null,
  getClipboardFiles: () => [],
  imageAttachmentIsActive: () => false,
}));
mock.module(contextWindowStatsButtonPath, () => ({
  ContextWindowStatsButton: ({
    loadedSkills = [],
    sessionSpendUsd,
  }: {
    loadedSkills?: Array<{ name: string }>;
    sessionSpendUsd?: number | null;
  }) => (
    <span data-testid="context-loaded-skills" data-session-spend={sessionSpendUsd}>
      {loadedSkills.map((skill) => skill.name).join(",")}
    </span>
  ),
}));
mock.module(useImportPickerPath, () => ({
  useImportPicker: () => ({
    codeFolderInputRef: { current: null },
    pickCodeFolder: () => {},
    onCodeFolderInputChange: () => {},
  }),
}));
mock.module(importChipsRowPath, () => ({
  ImportChipsRow: () => null,
}));
mock.module(importMenuPath, () => ({
  ImportMenu: () => <button type="button" aria-label="Attach files" />,
}));
mock.module(importsStorePath, () => ({
  useChipsForKey: () => [],
}));
mock.module(commentChipsRowPath, () => ({
  CommentChipsRow: () => null,
}));
mock.module(commentStorePath, () => ({
  useCommentStore: (
    selector: (s: { staged: Record<string, string[]>; clearStaged: (taskId: string) => void }) => unknown,
  ) => selector(commentStoreState),
}));
const sendCommentsToAICalls: Array<{ taskId: string; commentIds: string[]; input: Record<string, unknown> }> = [];
mock.module("@/api/comments", () => ({
  sendCommentsToAI: async (taskId: string, commentIds: string[], input: Record<string, unknown>) => {
    sendCommentsToAICalls.push({ taskId, commentIds, input });
    return { sessionId: "s", messageId: "m", taskId, commentIds };
  },
}));

afterAll(() => {
  mock.restore();
});

const { AgentPromptBar } = await import("../AgentPromptBar");
const { useAgentVideoContext } = await import("../../../hooks/use-agent-video-context");
const { readAgentV2RouteState } = await import("../../../lib/agent-v2-route-state");
const { useVideoStudioStore } = await import("../../../stores/video-studio-store");
const { useComposerSkills } = await import("../use-composer-skills");
const { SkillSlashMenu } = await import("../SkillSlashMenu");
const { ComposerAppChip } = await import("../AppChip");
const { ComposerSkillChip } = await import("../ComposerSkillChip");
const { ComposerMentionMenu, useComposerMentionMenuNavigation } = await import("../ComposerMentionMenu");
const { findAgentFusionMentionToken, getAgentFusionSuggestions, replaceAgentFusionMentionToken } = await import(
  "../../../lib/agent-fusion-ui"
);

interface RenderOptions {
  running?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  idleSubmitLabel?: string;
  disabled?: boolean;
  contextStats?: ContextWindowStats | null;
  loadedSkills?: Array<{ id: string; slug: string; name: string }>;
  sessionSpendUsd?: number | null;
  onCompact?: () => void;
  compacting?: boolean;
}

function render(options: RenderOptions = {}): string {
  const {
    running = false,
    stopping = false,
    onStop = () => {},
    idleSubmitLabel,
    disabled = false,
    contextStats,
    loadedSkills,
    sessionSpendUsd,
    onCompact,
    compacting,
  } = options;
  return renderToString(
    <AgentPromptBar
      taskId="task-1"
      projectId={null}
      provider="claude"
      model="claude-opus-4-8[1m]"
      favoriteModel="claude-opus-4-8[1m]"
      imageModel="gpt-image-1"
      reasoningEffort="medium"
      onModelChange={() => {}}
      onFavoriteModelChange={() => {}}
      onReasoningEffortChange={() => {}}
      onSent={() => {}}
      disabled={disabled}
      running={running}
      stopping={stopping}
      onStop={onStop}
      contextStats={contextStats}
      loadedSkills={loadedSkills}
      sessionSpendUsd={sessionSpendUsd}
      {...(onCompact ? { onCompact } : {})}
      {...(compacting ? { compacting } : {})}
      idleSubmitLabel={idleSubmitLabel}
    />,
  );
}

const contextStats: ContextWindowStats = {
  usedTokens: 12_000,
  maxTokens: 200_000,
  usedPercent: 6,
  usedLabel: "12k",
  maxLabel: "200k",
  percentLabel: "6.0%",
  omittedToolResultTokens: 0,
  omittedToolResultLabel: null,
  omittedToolResultCount: 0,
  latestUsage: null,
  pricingThreshold: null,
  segments: [],
  tone: "neutral",
};

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML('<div id="root"></div>');
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    File: window.File,
    SVGElement: window.SVGElement,
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

function enterEvent(window: Window, metaKey = false): Event {
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    key: { value: "Enter" },
    metaKey: { value: metaKey },
    ctrlKey: { value: false },
    shiftKey: { value: false },
    isComposing: { value: false },
  });
  return event;
}

function undoEvent(window: Window): Event {
  const event = new window.Event("keydown", { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    key: { value: "z" },
    metaKey: { value: true },
    ctrlKey: { value: false },
    shiftKey: { value: false },
    isComposing: { value: false },
  });
  return event;
}

test("chat-v1 preserves caller-provided submit labels and passive chip", () => {
  chatV1Enabled = true;
  const html = render({ idleSubmitLabel: "Continue draft" });
  chatV1Enabled = false;
  expect(html).toContain("Continue draft");
  expect(html).not.toContain('aria-label="Remove agent"');
});

test("chat-v1 task composer keeps the default Send label", () => {
  chatV1Enabled = true;
  const html = render();
  chatV1Enabled = false;
  expect(html).toContain(">Send<");
  expect(html).not.toContain(">Run<");
});

describe("AgentPromptBar pause control", () => {
  afterEach(() => {
    // The composer saves its draft per task on unmount (tabs J1); drop it so
    // one scenario's typed text cannot seed the next scenario's mount.
    useAgentDraftStore.setState({ draftByTask: {} });
    // Attachments are kept per chat the same way.
    useComposerAttachmentDraftsStore.setState({ entries: {} });
    listSkillsCalls.length = 0;
    listSkillsResult = { skills: [] };
    getSkillFilesCalls.length = 0;
    getSkillFilesImpl = () => Promise.resolve({ files: [], entrypoint: null });
    sendCommentsToAICalls.length = 0;
    sendMessageCalls.length = 0;
    sendMessageOptionsCalls.length = 0;
    sendMessageImpl = () => Promise.reject(new Error("not used in this test"));
    commentStoreState.staged = {};
    commentStoreState.clearStagedCalls.length = 0;
    uploadFileToProjectMock.mockClear();
    uploadFileToProjectImpl = () => Promise.reject(new Error("not used in this test"));
  });

  test("does not render the pause button when the agent is not running", () => {
    const html = render({ running: false });
    expect(html).not.toContain('aria-label="Pause agent"');
    expect(html).not.toContain('aria-label="Pausing agent"');
    expect(html).toContain('aria-label="Use voice input"');
    // The submit button should still render in its non-running "Send" mode.
    expect(html).toContain("Send");
  });

  test("mounts one voice control on a phone, where the actions live on a single row", () => {
    mobileViewport = true;
    try {
      const html = render({ running: false });
      const voiceControls = html.split('data-voice-control="1"').length - 1;
      // Two would mean a hidden copy of the action row is still mounted, and
      // both instances would answer the same auto-start with their own
      // microphone session.
      expect(voiceControls).toBe(1);
      // The phone row is the Recents composer's: the mic stands alone, without the device chooser.
      expect(html).toContain('data-hide-device-selector="1"');
      expect(html).toMatch(/<form[^>]*class="[^"]*bg-background/);
      expect(html).not.toMatch(/<form[^>]*class="[^"]*bg-background\/80/);
      expect(html).not.toMatch(/<form[^>]*class="[^"]*backdrop-blur/);
    } finally {
      mobileViewport = false;
    }
  });

  test("gives the phone's send control an explicit button type, so a tap sends once", () => {
    mobileViewport = true;
    try {
      const html = render({ running: false });
      const sendControl = html.split('aria-label="Send prompt"')[0].split("<button").at(-1) ?? "";
      // Without this the control inherits type=submit inside the composer's
      // form and the prompt goes out twice: once through the form, once
      // through the click handler.
      expect(sendControl).toContain('type="button"');
    } finally {
      mobileViewport = false;
    }
  });

  test("keeps Send next to Pause on a phone, where Return writes a new line", () => {
    mobileViewport = true;
    try {
      const html = render({ running: true });
      // Return no longer queues a follow-up on a phone, so the button is the
      // only way to send one while the agent runs.
      expect(html).toContain('aria-label="Pause agent"');
      expect(html).toContain('aria-label="Send prompt"');
      expect(html).toMatch(/enterkeyhint="enter"/i);
    } finally {
      mobileViewport = false;
    }
  });

  test("on a phone Return writes a new line; ⌘/Ctrl+Enter still sends", async () => {
    mobileViewport = true;
    sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-1", queued: false });
    const { root, container, window } = setupDom();
    try {
      await act(async () => {
        root.render(
          <AgentPromptBar
            taskId="task-1"
            projectId="project-1"
            provider="claude"
            model="claude-opus-4-8[1m]"
            favoriteModel="claude-opus-4-8[1m]"
            reasoningEffort="medium"
            onModelChange={() => {}}
          />,
        );
      });
      const editor = container.querySelector<HTMLElement>(
        '[data-prompt-composer-editor][aria-label="Message the agent"]',
      );
      if (!editor) throw new Error("missing composer editor");
      await act(async () => {
        editor.replaceChildren(window.document.createTextNode("First line"));
        editor.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      const pressEnter = async (metaKey = false) => {
        const event = enterEvent(window, metaKey);
        await act(async () => {
          editor.dispatchEvent(event);
          await Promise.resolve();
          await Promise.resolve();
        });
        return event;
      };

      const plain = await pressEnter();
      // Not prevented: the editor inserts the line break itself.
      expect(plain.defaultPrevented).toBe(false);
      expect(sendMessageCalls).toHaveLength(0);

      const withMeta = await pressEnter(true);
      expect(withMeta.defaultPrevented).toBe(true);
      expect(sendMessageCalls).toHaveLength(1);
      await act(async () => root.unmount());
    } finally {
      mobileViewport = false;
    }
  });

  test("on a desktop Return still sends", async () => {
    sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-1", queued: false });
    const { root, container, window } = setupDom();
    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
        />,
      );
    });
    const editor = container.querySelector<HTMLElement>(
      '[data-prompt-composer-editor][aria-label="Message the agent"]',
    );
    if (!editor) throw new Error("missing composer editor");
    await act(async () => {
      editor.replaceChildren(window.document.createTextNode("Ship it"));
      editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      editor.dispatchEvent(enterEvent(window));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(sendMessageCalls).toHaveLength(1);
    await act(async () => root.unmount());
  });

  // #4468: while the brief holds the task's first message, a send answers it.
  for (const outcome of ["answered", "refused"] as const) {
    test(`a send while the brief holds the task answers it and starts no turn (${outcome})`, async () => {
      sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-1", queued: false });
      const answers: string[] = [];
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(
          <AgentPromptBar
            taskId="task-1"
            projectId="project-1"
            provider="claude"
            model="claude-opus-4-8[1m]"
            favoriteModel="claude-opus-4-8[1m]"
            reasoningEffort="medium"
            onModelChange={() => {}}
            onAnswerPrompt={async (text) => {
              answers.push(text);
              if (outcome === "refused") throw new Error("The answer could not be saved.");
            }}
          />,
        );
      });
      const editor = container.querySelector<HTMLElement>(
        '[data-prompt-composer-editor][aria-label="Message the agent"]',
      );
      if (!editor) throw new Error("missing composer editor");
      await act(async () => {
        editor.replaceChildren(window.document.createTextNode("Home bakers"));
        editor.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        editor.dispatchEvent(enterEvent(window));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(answers).toEqual(["Home bakers"]);
      expect(sendMessageCalls).toHaveLength(0);
      // A send that could not land keeps the words; one that landed clears them.
      expect(editor.textContent ?? "").toBe(outcome === "refused" ? "Home bakers" : "");
      await act(async () => root.unmount());
    });
  }

  test("a phone's context sheet keeps the loaded skills, the spend and Compact", () => {
    mobileViewport = true;
    try {
      const html = render({
        running: false,
        contextStats,
        loadedSkills: [{ id: "skill-1", slug: "brand-voice", name: "Brand voice" }],
        sessionSpendUsd: 0.42,
        onCompact: () => {},
      });
      // Without these threaded through the picker row the phone's sheet shows
      // the ring and nothing else — no cost, no skills, and no way to compact.
      expect(html).toContain("Brand voice");
      expect(html).toContain("Compact");
      expect(html).toContain("0.42");
    } finally {
      mobileViewport = false;
    }
  });

  test("uses the supplied idle submit label on non-task surfaces", () => {
    const html = render({ running: false, idleSubmitLabel: "New chat" });
    expect(html).toContain("New chat");
    expect(html).not.toContain("Send");
  });

  test("does not render the image-model pill in the composer (moved under generated images)", () => {
    const html = render({ running: false });
    expect(html).not.toContain("Image:");
  });

  test("no longer renders the open-preview support note inside the composer (moved below it)", () => {
    const html = render({ running: false, contextStats });
    expect(html).not.toContain("Studio is in open preview");
    expect(html).not.toContain("Tell support");
  });

  test("forwards loaded session skills to the context viewer", () => {
    const html = render({
      contextStats,
      loadedSkills: [{ id: "skill-1", slug: "ship-loop", name: "Ship loop" }],
    });

    expect(html).toContain('data-testid="context-loaded-skills"');
    expect(html).toContain("Ship loop");
  });

  test("forwards billed session spend to the context viewer", () => {
    const html = render({ contextStats, sessionSpendUsd: 4.25 });

    expect(html).toContain('data-session-spend="4.25"');
  });

  test("uses the shared adaptive prompt editor sizing and typography", () => {
    const html = render({ running: false });
    expect(html).toContain("data-prompt-composer-editor");
    expect(html).toContain('role="textbox"');
    expect(html).toContain('aria-label="Message the agent"');
    expect(html).toContain('aria-multiline="true"');
    expect(html).toContain("field-sizing-content");
    expect(html).toContain("min-h-16");
    expect(html).not.toContain("min-h-24");
    // Capped by the window and by the chat pane, so a short window or pane keeps Send in view.
    expect(html).toContain("max-h-[min(32rem,40dvh,calc(100cqh-14rem))]");
    expect(html).not.toContain("max-h-64");
    expect(html).not.toContain("max-h-160");
    expect(html).not.toContain("max-h-44");
    expect(html).toContain("text-sm");
    expect(html).toContain("leading-relaxed");
  });

  test("forwards disabled and accessibility behavior to the shared editor", () => {
    const html = render({ running: false, disabled: true });
    expect(html).toContain('aria-label="Message the agent"');
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('contentEditable="false"');
    expect(html).toContain('tabindex="-1"');
  });

  test("renders an enabled Pause button with the Square glyph while running", () => {
    const html = render({ running: true, stopping: false });
    expect(html).toContain('aria-label="Pause agent"');
    expect(html).not.toContain('aria-label="Pausing agent"');
    // Square renders as a line glyph (no fill), sized to match the plus icon.
    expect(html).toContain("lucide-square");
    expect(html).not.toContain("fill-current");
    expect(html).not.toContain("animate-spin");
    // The pause button itself must not be disabled while running.
    expect(html).not.toMatch(/<button[^>]*disabled[^>]*aria-label="Pause agent"/);
    expect(html).not.toMatch(/<button[^>]*aria-label="Pause agent"[^>]*disabled/);
    // Running mode swaps the single primary button to Stop — no separate Queue
    // button (Enter still queues; see queued-prompt mechanic).
    expect(html).not.toContain("Queue");
  });

  test("renders one shared attach trigger while running", () => {
    const html = render({ running: true });
    expect((html.match(/aria-label="Attach files"/g) ?? []).length).toBe(1);
  });

  test("renders a disabled spinning Pausing button while stopping", () => {
    const html = render({ running: true, stopping: true });
    expect(html).toContain('aria-label="Pausing agent"');
    expect(html).not.toContain('aria-label="Pause agent"');
    expect(html).toContain("animate-spin");
    expect(html).toMatch(/<button[^>]*disabled[^>]*aria-label="Pausing agent"/);
  });

  test("disables the pause button when no onStop handler is wired", () => {
    const html = renderToString(
      <AgentPromptBar
        taskId="task-1"
        projectId={null}
        provider="claude"
        model="claude-opus-4-8[1m]"
        favoriteModel="claude-opus-4-8[1m]"
        imageModel="gpt-image-1"
        reasoningEffort="medium"
        onModelChange={() => {}}
        onFavoriteModelChange={() => {}}
        onReasoningEffortChange={() => {}}
        onSent={() => {}}
        running
      />,
    );

    expect(html).toContain('aria-label="Pause agent"');
    expect(html).toMatch(/<button[^>]*disabled[^>]*aria-label="Pause agent"/);
  });

  test("loads installed project skills without filtering manual skills out of chat", async () => {
    const { root } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          imageModel="gpt-image-1"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onFavoriteModelChange={() => {}}
          onReasoningEffortChange={() => {}}
          onSent={() => {}}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(listSkillsCalls).toContainEqual({ projectId: "project-1", installed: true });
    expect(listSkillsCalls.some((params) => params && "sourceKind" in params)).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  function installedBrandSkill() {
    return {
      id: "skill-brand",
      slug: "brand-consistency",
      name: "Brand consistency",
      description: "Keep brand language honest.",
      longDescription: "Keep brand language honest.",
      ownerTeamId: null,
      visibility: "team",
      category: "Brand Kit",
      tags: [],
      sourceKind: "system",
      sourceUrl: null,
      scopeLabel: "Team",
      verified: true,
      likesCount: 0,
      installsCount: 1,
      runsCount: 0,
      activeUsersCount: 0,
      installed: true,
      likedByMe: false,
      createdBy: null,
      status: "active",
      validationStatus: "system",
      riskLevel: "low",
      sourceCommitSha: null,
      files: [],
      createdAt: "2026-08-20T00:00:00Z",
      updatedAt: "2026-08-20T00:00:00Z",
      latestVersionId: "77777777-7777-4777-8777-777777777777",
      latestVersionLabel: "v2",
    };
  }

  function ComposerSkillHarness({
    text,
    projectId = "project-1",
    taskId = "task-1",
  }: {
    text: string;
    projectId?: string;
    taskId?: string;
  }) {
    const editorRef = { current: null };
    const [value, setValue] = useState(text);
    const [submitted, setSubmitted] = useState(false);
    const composer = useComposerSkills({
      projectId,
      taskId,
      value,
      setValue,
      editorRef,
    });
    const [agentMentionToken, setAgentMentionToken] = useState(() => findAgentFusionMentionToken(text, text.length));
    useEffect(() => {
      composer.refreshSlashToken(value, value.length);
      setAgentMentionToken(findAgentFusionMentionToken(value, value.length));
    }, [composer.projectSkills, composer.refreshSlashToken, value]);
    const agentMentionSuggestions = agentMentionToken
      ? getAgentFusionSuggestions(agentMentionToken.query).map((provider) => ({
          type: "agent" as const,
          key: `agent-${provider}`,
          provider,
          defaultModel: { id: "gpt-6.1-terra" as const, label: "GPT-6.1 Terra" },
          hasModels: false,
          expanded: false,
        }))
      : [];
    const selectAgentMention = (suggestion: (typeof agentMentionSuggestions)[number]): void => {
      if (!agentMentionToken) return;
      const next = replaceAgentFusionMentionToken(value, agentMentionToken, suggestion.provider);
      setValue(next.value);
      setAgentMentionToken(null);
    };
    const agentMentionNavigation = useComposerMentionMenuNavigation(agentMentionSuggestions, selectAgentMention);
    const preview =
      composer.selectedSkills[0] !== undefined
        ? composer.skillTextPreviews[composer.selectedSkills[0].skill.id]
        : undefined;
    return (
      <>
        <div
          data-testid="composer-editor"
          onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
            if (agentMentionToken && event.key === "Escape") {
              event.preventDefault();
              setAgentMentionToken(null);
              return;
            }
            if (
              agentMentionToken &&
              !(event.key === "Enter" && event.shiftKey) &&
              agentMentionNavigation.onKeyDown(event.key)
            ) {
              event.preventDefault();
              return;
            }
            if (composer.onSlashKeyDown(event)) return;
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              setSubmitted(true);
            }
          }}
        />
        <span data-testid="composer-text">{value}</span>
        <span data-testid="submitted">{submitted ? "yes" : "no"}</span>
        <span data-testid="selected-skill-placements">
          {composer.selectedSkills.map((item) => `${item.skill.id}:${item.insertAt}`).join(",")}
        </span>
        <span data-testid="selected-apps">{composer.selectedApps.map((app) => app.installationId).join(",")}</span>
        <span data-testid="app-unavailable">{composer.unavailableSelectedAppError ?? "none"}</span>
        {composer.selectedApps.map((app) => (
          <ComposerAppChip key={app.installationId} app={app} onRemove={() => composer.removeApp(app.installationId)} />
        ))}
        <span data-testid="open-skill-id">{composer.openSkillId ?? "closed"}</span>
        <span data-testid="skill-preview-ids">{Object.keys(composer.skillTextPreviews).sort().join(",")}</span>
        {composer.selectedSkills.map((item) => (
          <ComposerSkillChip
            key={item.skill.id}
            skill={item.skill}
            preview={composer.skillTextPreviews[item.skill.id]}
            open={composer.openSkillId === item.skill.id}
            onOpenChange={(open) => composer.setOpenSkillId(open ? item.skill.id : null)}
            onRemove={() => composer.removeSkill(item.skill.id)}
            onLoadPreview={() => composer.loadSkillTextPreview(item.skill)}
          />
        ))}
        <button
          type="button"
          data-testid="reopen-preview"
          onClick={() => {
            const selected = composer.selectedSkills[0];
            if (selected) composer.loadSkillTextPreview(selected.skill);
          }}
        >
          Reopen preview
        </button>
        <button
          type="button"
          data-testid="open-preview"
          onClick={() => {
            const selected = composer.selectedSkills[0];
            if (!selected) return;
            composer.setOpenSkillId(selected.skill.id);
            composer.loadSkillTextPreview(selected.skill);
          }}
        >
          Open preview
        </button>
        <button
          type="button"
          data-testid="seed-ten-skills"
          onClick={() =>
            composer.setSelectedSkills(
              composer.projectSkills.slice(0, 10).map((skill, insertAt) => ({ skill, insertAt })),
            )
          }
        >
          Seed ten skills
        </button>
        <button
          type="button"
          data-testid="select-eleventh-skill"
          onClick={() => {
            const skill = composer.projectSkills[10];
            if (skill) composer.selectSlashItem({ kind: "skill", skill });
          }}
        >
          Select eleventh skill
        </button>
        <span data-testid="preview-state">
          {preview?.loading ? "loading" : preview?.error ? "error" : preview?.text ? "ready" : "idle"}
        </span>
        {agentMentionToken ? (
          <ComposerMentionMenu
            suggestions={agentMentionSuggestions}
            activeIndex={agentMentionNavigation.activeIndex}
            onActiveIndexChange={agentMentionNavigation.setActiveIndex}
            onSelect={selectAgentMention}
          />
        ) : null}
        {composer.slashToken ? (
          <SkillSlashMenu
            items={composer.slashSuggestions}
            activeIndex={composer.slashNavigation.activeIndex}
            onActiveIndexChange={composer.slashNavigation.setActiveIndex}
            onSelect={composer.selectSlashItem}
          />
        ) : null}
      </>
    );
  }

  test("opens the slash menu after / plus a query without mocking slash tokens away", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    const { root, container } = setupDom();

    await act(async () => {
      root.render(<ComposerSkillHarness text="/br" />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listSkillsCalls).toContainEqual({ projectId: "project-1", installed: true });
    expect(container.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Project skills and apps");
    expect(container.textContent).toContain("/brand-consistency");
    expect(container.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      root.unmount();
    });
  });

  test("hides inactive installed skills from the slash menu", async () => {
    const active = installedBrandSkill();
    listSkillsResult = {
      skills: [
        active,
        { ...active, id: "skill-draft", slug: "draft-skill", name: "Draft skill", status: "draft" },
        {
          ...active,
          id: "skill-quarantined",
          slug: "quarantined-skill",
          name: "Quarantined skill",
          status: "quarantined",
        },
      ],
    };
    const { root, container } = setupDom();

    await act(async () => {
      root.render(<ComposerSkillHarness text="/" />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("/brand-consistency");
    expect(container.textContent).not.toContain("/draft-skill");
    expect(container.textContent).not.toContain("/quarantined-skill");

    await act(async () => {
      root.unmount();
    });
  });

  test("does not insert a chip for an English request with no slash", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    const { root, container } = setupDom();

    await act(async () => {
      root.render(<ComposerSkillHarness text="use the ship-loop skill on this landing page" />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(container.textContent).not.toContain("Selected skill");
    expect(container.querySelector('[data-testid="composer-text"]')?.textContent).toBe(
      "use the ship-loop skill on this landing page",
    );

    await act(async () => {
      root.unmount();
    });
  });

  test("does not open the slash menu for $ship-loop", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    const { root, container } = setupDom();

    await act(async () => {
      root.render(<ComposerSkillHarness text="$ship-loop" />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(container.querySelector('[data-testid="composer-text"]')?.textContent).toBe("$ship-loop");
    expect(container.textContent).not.toContain("Selected skill");

    await act(async () => {
      root.unmount();
    });
  });

  async function settleComposer(root: Root, container: HTMLElement, text: string): Promise<void> {
    await act(async () => {
      root.render(<ComposerSkillHarness text={text} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="composer-text"]')).not.toBeNull();
  }

  function dispatchComposerKey(container: HTMLElement, window: Window, key: string, shiftKey = false): Event {
    const editor = container.querySelector<HTMLElement>('[data-testid="composer-editor"]');
    if (!editor) throw new Error("missing composer editor");
    const event = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "key", { value: key });
    Object.defineProperty(event, "shiftKey", { value: shiftKey });
    editor.dispatchEvent(event);
    return event;
  }

  function boundApp(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: "binding-1",
      teamId: "team-1",
      installationId: "inst-linear",
      serverId: "server-1",
      versionId: "version-1",
      scopeType: "project",
      scopeId: "project-1",
      enabled: true,
      priority: 0,
      activationMode: "available",
      createdAt: "2026-08-20T00:00:00Z",
      slug: "linear",
      displayName: "Linear",
      ...overrides,
    };
  }

  test("offers bound apps under the Apps group and selects one into a removable chip", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    availabilityResult = { bindings: [boundApp()] };
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "/lin");

    expect(availabilityCalls).toContainEqual({ projectId: "project-1", taskId: "task-1" });
    const option = container.querySelector<HTMLElement>('[id="skill-slash-listbox-app-inst-linear"]');
    if (!option) throw new Error("missing app option");
    expect(container.textContent).toContain("Project");

    await act(async () => {
      option.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
    });

    expect(container.querySelector('[data-testid="selected-apps"]')?.textContent).toBe("inst-linear");
    expect(container.querySelector('[data-testid="composer-text"]')?.textContent).toBe("");

    const remove = container.querySelector<HTMLElement>('[aria-label="Remove Linear"]');
    if (!remove) throw new Error("missing app remove control");
    await act(async () => {
      remove.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="selected-apps"]')?.textContent).toBe("");

    await act(async () => {
      root.unmount();
    });
  });

  test("counts selected skills and apps against one ten-item limit", async () => {
    listSkillsResult = {
      skills: Array.from({ length: 11 }, (_, index) => ({
        ...installedBrandSkill(),
        id: `skill-${index}`,
        slug: `skill-${index}`,
        name: `Skill ${index}`,
      })),
    };
    availabilityResult = { bindings: [boundApp()] };
    const { root, container } = setupDom();
    await settleComposer(root, container, "/lin");

    expect(container.querySelector('[id="skill-slash-listbox-app-inst-linear"]')).not.toBeNull();
    const seed = container.querySelector<HTMLElement>('[data-testid="seed-ten-skills"]');
    if (!seed) throw new Error("missing seed control");
    await act(async () => {
      seed.click();
    });

    expect(container.querySelector('[role="listbox"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test("flags a selected app that left availability instead of dropping it from the draft", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    availabilityResult = { bindings: [boundApp()] };
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "/lin");

    const option = container.querySelector<HTMLElement>('[id="skill-slash-listbox-app-inst-linear"]');
    if (!option) throw new Error("missing app option");
    await act(async () => {
      option.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('[data-testid="app-unavailable"]')?.textContent).toBe("none");

    availabilityResult = { bindings: [] };
    await act(async () => {
      root.render(<ComposerSkillHarness text="" taskId="task-2" />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="selected-apps"]')?.textContent).toBe("inst-linear");
    expect(container.querySelector('[data-testid="app-unavailable"]')?.textContent).toBe("App no longer available");

    await act(async () => {
      root.unmount();
    });
  });

  test("selects a slash suggestion into an honest Selected skill chip and removes the token", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "/br");

    const option = container.querySelector<HTMLElement>('[role="option"]');
    if (!option) throw new Error("missing slash option");
    await act(async () => {
      option.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
    });

    expect(
      container.querySelector(
        '[aria-label="Selected skill Brand consistency. Not loaded until this message is sent."]',
      ),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-text"]')?.textContent).toBe("");
    expect(container.querySelector('[role="listbox"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test("clears selected skill placements and preview state when the project changes", async () => {
    const projectASkill = installedBrandSkill();
    const projectBSkill = {
      ...installedBrandSkill(),
      id: "88888888-8888-4888-8888-888888888888",
      slug: "project-b-skill",
      name: "Project B skill",
    };
    let resolveProjectAPreview:
      | ((value: { files: Array<{ path: string; content: string }>; entrypoint: string | null }) => void)
      | null = null;
    getSkillFilesImpl = () =>
      new Promise((resolve) => {
        resolveProjectAPreview = resolve;
      });
    listSkillsResult = { skills: [projectASkill] };
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(<ComposerSkillHarness text="/br" projectId="project-a" />);
      await Promise.resolve();
      await Promise.resolve();
    });
    const option = container.querySelector<HTMLElement>('[role="option"]');
    if (!option) throw new Error("missing project A slash option");
    await act(async () => {
      option.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="open-preview"]')?.click();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="selected-skill-placements"]')?.textContent).toBe(
      `${projectASkill.id}:0`,
    );
    expect(container.querySelector('[data-testid="open-skill-id"]')?.textContent).toBe(projectASkill.id);
    expect(container.querySelector('[data-testid="skill-preview-ids"]')?.textContent).toBe(projectASkill.id);
    expect(container.querySelector('[data-testid="preview-state"]')?.textContent).toBe("loading");

    listSkillsResult = { skills: [projectBSkill] };
    await act(async () => {
      root.render(<ComposerSkillHarness text="" projectId="project-b" />);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(listSkillsCalls).toContainEqual({ projectId: "project-b", installed: true });
    expect(container.querySelector('[data-testid="selected-skill-placements"]')?.textContent).toBe("");
    expect(container.querySelector('[data-testid="open-skill-id"]')?.textContent).toBe("closed");
    expect(container.querySelector('[data-testid="skill-preview-ids"]')?.textContent).toBe("");
    expect(container.querySelector('[data-testid="preview-state"]')?.textContent).toBe("idle");
    expect(container.querySelector(`[aria-label^="Selected skill ${projectASkill.name}"]`)).toBeNull();

    await act(async () => {
      resolveProjectAPreview?.({
        files: [{ path: "SKILL.md", content: "# Project A only" }],
        entrypoint: "SKILL.md",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="skill-preview-ids"]')?.textContent).toBe("");

    await act(async () => {
      root.unmount();
    });
  });

  test("keeps the composer selection within the server limit of ten skills", async () => {
    listSkillsResult = {
      skills: Array.from({ length: 11 }, (_, index) => ({
        ...installedBrandSkill(),
        id: `skill-${index}`,
        slug: `skill-${index}`,
        name: `Skill ${index}`,
      })),
    };
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "/skill-10");

    const seedButton = container.querySelector<HTMLElement>('[data-testid="seed-ten-skills"]');
    const selectButton = container.querySelector<HTMLElement>('[data-testid="select-eleventh-skill"]');
    if (!seedButton || !selectButton) throw new Error("missing composer skill limit controls");
    await act(async () => {
      seedButton.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    await act(async () => {
      selectButton.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(container.querySelectorAll('[aria-label^="Selected skill "]')).toHaveLength(10);
    expect(container.querySelector('[data-testid="composer-text"]')?.textContent).toBe("/skill-10");
    expect(container.querySelector('[role="listbox"]')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test("pins the selected skill version on an immediate submit", async () => {
    const skill = installedBrandSkill();
    listSkillsResult = { skills: [skill] };
    const onSubmitPrompt = mock(async () => ({ sessionId: "session-1", messageId: "message-1", queued: false }));
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onSubmitPrompt={onSubmitPrompt}
        />,
      );
      await Promise.resolve();
    });
    const editor = container.querySelector<HTMLElement>(
      '[data-prompt-composer-editor][aria-label="Message the agent"]',
    );
    if (!editor) throw new Error("missing composer editor");
    await act(async () => {
      editor.replaceChildren(window.document.createTextNode("Apply /brand-consistency"));
      editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSubmitPrompt).toHaveBeenCalledWith({
      content: "Apply",
      skillIds: [skill.id],
      skillPlacements: [{ skillId: skill.id, versionId: skill.latestVersionId, insertAt: 5 }],
      attachments: [],
    });

    await act(async () => root.unmount());
  });

  test("shows a message that is sending as busy, not refused", async () => {
    let resolveSubmit: (value: { sessionId: string; messageId: string; queued: boolean }) => void = () => {};
    const onSubmitPrompt = mock(
      () =>
        new Promise<{ sessionId: string; messageId: string; queued: boolean }>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onSubmitPrompt={onSubmitPrompt}
        />,
      );
      await Promise.resolve();
    });
    const editor = () =>
      container.querySelector<HTMLElement>('[data-prompt-composer-editor][aria-label="Message the agent"]');
    if (!editor()) throw new Error("missing composer editor");
    await act(async () => {
      editor()?.replaceChildren(window.document.createTextNode("Ship it"));
      editor()?.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
    // Mid-send the composer still refuses input, so a second message cannot race the first...
    expect(editor()?.getAttribute("aria-disabled")).toBe("true");
    expect(editor()?.getAttribute("tabindex")).toBe("-1");
    // ...but it is not painted as refused under the pointer that just sent.
    expect(editor()?.className).not.toContain("cursor-not-allowed");
    expect(editor()?.className).not.toContain("opacity-60");

    await act(async () => {
      resolveSubmit({ sessionId: "session-1", messageId: "message-1", queued: false });
      await Promise.resolve();
    });
    await act(async () => root.unmount());
  });

  test("preserves the prompt and sends nothing when inline skills exceed the server limit", async () => {
    const skills = Array.from({ length: 11 }, (_, index) => ({
      ...installedBrandSkill(),
      id: `skill-${index}`,
      slug: `skill-${index}`,
      name: `Skill ${index}`,
    }));
    listSkillsResult = { skills };
    const prompt = `Apply these ${skills.map((skill) => `/${skill.slug}`).join(" ")}`;
    const onSubmitPrompt = mock(async () => ({ sessionId: "session-1", messageId: "message-1", queued: false }));
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onSubmitPrompt={onSubmitPrompt}
        />,
      );
      await Promise.resolve();
    });
    const editor = container.querySelector<HTMLElement>(
      '[data-prompt-composer-editor][aria-label="Message the agent"]',
    );
    if (!editor) throw new Error("missing composer editor");
    await act(async () => {
      editor.replaceChildren(window.document.createTextNode(prompt));
      editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onSubmitPrompt).not.toHaveBeenCalled();
    expect(editor.textContent).toBe(prompt);
    expect(container.textContent).toContain("You can use up to 10 skills and apps in one message.");

    await act(async () => root.unmount());
  });

  test("keeps the frozen skill version while a local queued prompt drains", async () => {
    const skill = installedBrandSkill();
    const selectedVersionId = skill.latestVersionId;
    listSkillsResult = { skills: [skill] };
    let turnStarted = false;
    const onSubmitPrompt = mock(async () => {
      if (!turnStarted) {
        turnStarted = true;
        throw turnNotStartedConflict();
      }
      return { sessionId: "session-1", messageId: "message-1", queued: false };
    });
    const { root, container, window } = setupDom();
    const renderPrompt = (running: boolean) => (
      <AgentPromptBar
        taskId="task-1"
        projectId="project-1"
        provider="claude"
        model="claude-opus-4-8[1m]"
        favoriteModel="claude-opus-4-8[1m]"
        reasoningEffort="medium"
        onModelChange={() => {}}
        onSubmitPrompt={onSubmitPrompt}
        running={running}
      />
    );

    await act(async () => {
      root.render(renderPrompt(true));
      await Promise.resolve();
    });
    const editor = container.querySelector<HTMLElement>(
      '[data-prompt-composer-editor][aria-label="Message the agent"]',
    );
    if (!editor) throw new Error("missing composer editor");
    await act(async () => {
      editor.replaceChildren(window.document.createTextNode("Queue /brand-consistency next"));
      editor.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("1 queued for next turn");

    skill.latestVersionId = "88888888-8888-4888-8888-888888888888";
    await act(async () => {
      root.render(renderPrompt(false));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onSubmitPrompt).toHaveBeenCalledWith({
      content: "Queue next",
      skillIds: [skill.id],
      skillPlacements: [{ skillId: skill.id, versionId: selectedVersionId, insertAt: 6 }],
      attachments: [],
    });
    expect(onSubmitPrompt).toHaveBeenCalledTimes(2);
    expect(onSubmitPrompt.mock.calls[1]?.[0].skillPlacements).not.toContainEqual(
      expect.objectContaining({ versionId: skill.latestVersionId }),
    );

    await act(async () => root.unmount());
  });

  test("does not submit on Shift+Enter while the slash menu is open", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "/br");
    expect(container.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Project skills and apps");

    await act(async () => {
      dispatchComposerKey(container, window, "Enter", true);
    });

    expect(container.querySelector('[data-testid="submitted"]')?.textContent).toBe("no");
    expect(container.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Project skills and apps");
    expect(
      container.querySelector(
        '[aria-label="Selected skill Brand consistency. Not loaded until this message is sent."]',
      ),
    ).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  test("keeps Tab on a fusion @ token with chat-v1 enabled", async () => {
    chatV1Enabled = true;
    listSkillsResult = { skills: [installedBrandSkill()] };
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "@");
    expect(container.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Mentions");

    await act(async () => {
      dispatchComposerKey(container, window, "Tab");
    });

    chatV1Enabled = false;
    expect(container.querySelector('[data-testid="composer-text"]')?.textContent).toBe("@codex ");
    expect(container.querySelector('[aria-label="Mentions"]')).toBeNull();
    expect(
      container.querySelector(
        '[aria-label="Selected skill Brand consistency. Not loaded until this message is sent."]',
      ),
    ).toBeNull();
    expect(container.querySelector('[data-testid="submitted"]')?.textContent).toBe("no");

    await act(async () => {
      root.unmount();
    });
  });

  test("retries failed SKILL.md preview fetches on reopen and skips in-flight or successful previews", async () => {
    listSkillsResult = { skills: [installedBrandSkill()] };
    let pendingResolve:
      | ((value: { files: Array<{ path: string; content: string }>; entrypoint: string | null }) => void)
      | null = null;
    getSkillFilesImpl = () =>
      new Promise((resolve, reject) => {
        if (getSkillFilesCalls.length === 1) {
          reject(new Error("preview unavailable"));
          return;
        }
        pendingResolve = resolve;
      });
    const { root, container, window } = setupDom();
    await settleComposer(root, container, "/br");
    const option = container.querySelector<HTMLElement>('[role="option"]');
    if (!option) throw new Error("missing slash option");
    await act(async () => {
      option.dispatchEvent(new window.Event("mousedown", { bubbles: true, cancelable: true }));
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="reopen-preview"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getSkillFilesCalls).toEqual([
      { slug: "brand-consistency", versionId: "77777777-7777-4777-8777-777777777777" },
    ]);
    expect(container.querySelector('[data-testid="preview-state"]')?.textContent).toBe("error");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="reopen-preview"]')?.click();
      await Promise.resolve();
    });
    expect(getSkillFilesCalls).toEqual([
      { slug: "brand-consistency", versionId: "77777777-7777-4777-8777-777777777777" },
      { slug: "brand-consistency", versionId: "77777777-7777-4777-8777-777777777777" },
    ]);
    expect(container.querySelector('[data-testid="preview-state"]')?.textContent).toBe("loading");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="reopen-preview"]')?.click();
      await Promise.resolve();
    });
    expect(getSkillFilesCalls).toHaveLength(2);

    await act(async () => {
      pendingResolve?.({
        files: [{ path: "SKILL.md", content: "# Brand consistency\n\nRead design.md first." }],
        entrypoint: "SKILL.md",
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="preview-state"]')?.textContent).toBe("ready");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="reopen-preview"]')?.click();
      await Promise.resolve();
    });
    expect(getSkillFilesCalls).toHaveLength(2);

    await act(async () => {
      root.unmount();
    });
  });

  test("a refused attachment explains the blocked Send in full, once, and removing it clears the reason", async () => {
    uploadFileToProjectImpl = () => Promise.reject(new Error("illustrator_not_pdf_compatible"));
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onSubmitPrompt={mock(async () => ({ sessionId: "s", messageId: "m", queued: false }))}
        />,
      );
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["%!PS-Adobe-3.0"], "flyer.ai", { type: "application/postscript" })],
    });
    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const reason =
      "This Illustrator file can't be read. Save it with 'Create PDF Compatible File' on, or export it to PDF, SVG or PNG, and attach that. Remove the file to send.";
    const alerts = Array.from(container.querySelectorAll('[role="alert"]')).map((node) => node.textContent ?? "");
    // Shown once, as its own wrapping line, not truncated into the toolbar.
    expect(alerts.filter((text) => text === reason)).toHaveLength(1);
    const send = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(send?.disabled).toBe(true);

    // This suite's editor stub renders each atom as a single "Remove test attachment" control.
    const remove = container.querySelector<HTMLButtonElement>('button[aria-label="Remove test attachment"]');
    if (!remove) throw new Error("missing attachment remove button");
    await act(async () => {
      remove.click();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("This Illustrator file can't be read");

    await act(async () => root.unmount());
  });

  test("uploads a normal attachment immediately, shows loading, and reuses it on submit", async () => {
    let resolveUpload!: (uploaded: { id: string; name: string; mimeType: string }) => void;
    uploadFileToProjectImpl = () =>
      new Promise((resolve) => {
        resolveUpload = resolve;
      });
    const onSubmitPrompt = mock(async () => ({ sessionId: "session-1", messageId: "message-1", queued: false }));
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onSubmitPrompt={onSubmitPrompt}
        />,
      );
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
    });

    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    const send = container.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(uploadFileToProjectMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.getAttribute("data-upload-status")).toBe(
      "uploading",
    );
    expect(send?.disabled).toBe(true);
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(onSubmitPrompt).not.toHaveBeenCalled();

    await act(async () => {
      resolveUpload({ id: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf" });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.getAttribute("data-upload-status")).toBe(
      "ready",
    );
    expect(send?.disabled).toBe(false);

    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uploadFileToProjectMock).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          { type: "file", fileId: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf", insertAt: 0 },
        ],
      }),
    );

    await act(async () => root.unmount());
  });

  test("retains a ready attachment upload across a rejected send and exact retry", async () => {
    uploadFileToProjectImpl = () =>
      Promise.resolve({ id: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf" });
    let sendAttempt = 0;
    const accessError = new Error("forbidden");
    const onAccessLoss = mock(() => true);
    const onSubmitPrompt = mock(async () => {
      sendAttempt += 1;
      if (sendAttempt === 1) throw accessError;
      return { sessionId: "session-1", messageId: "message-1", queued: false };
    });
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onSubmitPrompt={onSubmitPrompt}
          onAccessLoss={onAccessLoss}
        />,
      );
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const submit = async () => {
      await act(async () => {
        container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    await submit();
    expect(container.textContent).toContain("forbidden");
    expect(onAccessLoss).toHaveBeenCalledWith(accessError);
    expect(uploadFileToProjectMock).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(1);

    await submit();
    expect(uploadFileToProjectMock).toHaveBeenCalledTimes(1);
    expect(onSubmitPrompt).toHaveBeenCalledTimes(2);
    expect(onSubmitPrompt.mock.calls[0]?.[0]).toMatchObject({
      attachments: [
        { type: "file", fileId: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf", insertAt: 0 },
      ],
    });
    expect(onSubmitPrompt.mock.calls[1]?.[0]).toMatchObject({
      attachments: [
        { type: "file", fileId: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf", insertAt: 0 },
      ],
    });

    await act(async () => root.unmount());
  });

  test("reports a queued send rejection through the access-loss owner before retaining the queued draft", async () => {
    const accessError = new Error("forbidden");
    const onAccessLoss = mock(() => true);
    let turnStarted = false;
    sendMessageImpl = () => {
      if (turnStarted) return Promise.reject(accessError);
      turnStarted = true;
      return Promise.reject(turnNotStartedConflict());
    };
    uploadFileToProjectImpl = () =>
      Promise.resolve({ id: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf" });
    const { root, container, window } = setupDom();
    const renderPrompt = (running: boolean) => (
      <AgentPromptBar
        taskId="task-1"
        projectId="project-1"
        provider="claude"
        model="claude-opus-4-8[1m]"
        favoriteModel="claude-opus-4-8[1m]"
        reasoningEffort="medium"
        onModelChange={() => {}}
        running={running}
        onAccessLoss={onAccessLoss}
      />
    );

    await act(async () => {
      root.render(renderPrompt(true));
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("1 queued for next turn");

    await act(async () => {
      root.render(renderPrompt(false));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onAccessLoss).toHaveBeenCalledWith(accessError);
    expect(container.textContent).toContain("forbidden");
    expect(container.querySelector('[aria-label="Queued messages"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Delete queued message 1"]')).not.toBeNull();
    await act(async () => root.unmount());
  });

  test("atomically releases same-batch over-cap URLs and inserts only accepted registry IDs", async () => {
    uploadFileToProjectImpl = (_projectId, file) =>
      Promise.resolve({ id: `uploaded-${file.name}`, name: file.name, mimeType: file.type });
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
    };
    const { root, container, window } = setupDom();

    try {
      await act(async () => {
        root.render(
          <AgentPromptBar
            taskId="task-1"
            projectId="project-1"
            provider="claude"
            model="claude-opus-4-8[1m]"
            favoriteModel="claude-opus-4-8[1m]"
            reasoningEffort="medium"
            onModelChange={() => {}}
          />,
        );
      });
      const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
        (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
      );
      if (!promptInput) throw new Error("missing prompt file input");
      const files = Array.from(
        { length: MAX_PROMPT_ATTACHMENTS + 2 },
        (_, index) => new File([String(index)], `batch-${index}.txt`, { type: "text/plain" }),
      );
      Object.defineProperty(promptInput, "files", { configurable: true, value: files });
      await act(async () => {
        promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });

      const acceptedNames = files.slice(0, MAX_PROMPT_ATTACHMENTS).map((file) => file.name);
      expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe(
        String(MAX_PROMPT_ATTACHMENTS),
      );
      expect(
        Array.from(container.querySelectorAll<HTMLElement>("[data-prompt-atom-host]")).map(
          (host) => host.textContent?.replace("Remove", "") ?? "",
        ),
      ).toEqual(acceptedNames);
      expect(revoked).toEqual(files.slice(MAX_PROMPT_ATTACHMENTS).map((file) => `blob:${file.name}`));

      // The chat keeps its attachments past an unmount (a hidden tab, a chat
      // switch); their previews are freed when the chat's attachments go.
      await act(async () => root.unmount());
      expect(revoked).toHaveLength(files.length - MAX_PROMPT_ATTACHMENTS);
      for (const key of Object.keys(useComposerAttachmentDraftsStore.getState().entries)) {
        useComposerAttachmentDraftsStore.getState().setAtoms(key, []);
        useComposerAttachmentDraftsStore.getState().setDrafts(key, []);
      }
      expect(revoked).toHaveLength(files.length);
      for (const file of files) {
        expect(revoked.filter((url) => url === `blob:${file.name}`)).toHaveLength(1);
      }
    } finally {
      URL.revokeObjectURL = originalRevoke;
    }
  });

  test("keeps attachment registry and document ordered across two inserts before rerender", async () => {
    uploadFileToProjectImpl = (_projectId, file) =>
      Promise.resolve({ id: `uploaded-${file.name}`, name: file.name, mimeType: file.type });
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
        />,
      );
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");

    await act(async () => {
      Object.defineProperty(promptInput, "files", {
        configurable: true,
        value: [new File(["first"], "first.txt", { type: "text/plain" })],
      });
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      Object.defineProperty(promptInput, "files", {
        configurable: true,
        value: [new File(["second"], "second.txt", { type: "text/plain" })],
      });
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
    });

    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("2");
    expect(
      Array.from(container.querySelectorAll<HTMLElement>("[data-prompt-atom-host]")).map(
        (host) => host.textContent?.replace("Remove", "") ?? "",
      ),
    ).toEqual(["first.txt", "second.txt"]);

    await act(async () => root.unmount());
  });

  test("announces an in-flight upload on a phone, where no toolbar carries the status", async () => {
    mobileViewport = true;
    // Never resolves: the composer stays in its uploading state while we look.
    uploadFileToProjectImpl = () => new Promise(() => {});
    const { root, container, window } = setupDom();
    try {
      await act(async () => {
        root.render(
          <AgentPromptBar
            taskId="task-1"
            projectId="project-1"
            provider="claude"
            model="claude-opus-4-8[1m]"
            favoriteModel="claude-opus-4-8[1m]"
            reasoningEffort="medium"
            onModelChange={() => {}}
          />,
        );
      });
      const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
        (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
      );
      if (!promptInput) throw new Error("missing prompt file input");
      await act(async () => {
        Object.defineProperty(promptInput, "files", {
          configurable: true,
          value: [new File(["first"], "first.txt", { type: "text/plain" })],
        });
        promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      });

      // An `output` is a polite live region, so the phone hears the same
      // upload / sending / queued state the desktop toolbar shows in its span.
      const status = container.querySelector("output");
      expect(status?.textContent).toBe("Uploading attachments...");
      await act(async () => root.unmount());
    } finally {
      mobileViewport = false;
    }
  });

  test("clears nested file-drop state before the next drag cycle", async () => {
    uploadFileToProjectImpl = (_projectId, file) =>
      Promise.resolve({ id: `uploaded-${file.name}`, name: file.name, mimeType: file.type });
    const { root, container, window } = setupDom();
    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
        />,
      );
    });
    const form = container.querySelector<HTMLFormElement>("form");
    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    if (!form || !editor) throw new Error("missing composer drop targets");
    const dispatchFileDrag = (type: string, name: string) => {
      const file = new File([name], name, { type: "text/plain" });
      const event = new window.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", {
        value: { types: ["Files"], files: [file], items: [], dropEffect: "none", getData: () => "" },
      });
      editor.dispatchEvent(event);
    };

    await act(async () => dispatchFileDrag("dragenter", "first.txt"));
    expect(container.textContent).toContain("Drop files to attach");
    await act(async () => dispatchFileDrag("drop", "first.txt"));
    expect(container.textContent).not.toContain("Drop files to attach");

    await act(async () => dispatchFileDrag("dragenter", "second.txt"));
    expect(container.textContent).toContain("Drop files to attach");
    await act(async () => dispatchFileDrag("drop", "second.txt"));

    expect(container.textContent).not.toContain("Drop files to attach");
    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("2");
    await act(async () => root.unmount());
  });

  test("aborts an eager attachment upload when its draft is removed", async () => {
    let uploadSignal: AbortSignal | undefined;
    uploadFileToProjectImpl = (_projectId, _file, options) => {
      uploadSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("upload_aborted")), { once: true });
      });
    };
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
        />,
      );
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
    });

    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(uploadSignal?.aborted).toBe(false);

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Remove test attachment"]')
        ?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(uploadSignal?.aborted).toBe(true);
    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("0");
    await act(async () => root.unmount());
  });

  test("native cut removes intersected atom registries while text undo cannot resurrect its payload", async () => {
    let uploadSignal: AbortSignal | undefined;
    uploadFileToProjectImpl = (_projectId, _file, options) => {
      uploadSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("upload_aborted")), { once: true });
      });
    };
    const { root, container, window } = setupDom();
    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
        />,
      );
    });
    const editor = container.querySelector<HTMLElement>("[data-prompt-composer-editor]");
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!editor || !promptInput) throw new Error("missing composer controls");
    editor.replaceChildren(window.document.createTextNode("AB"));
    await act(async () => editor.dispatchEvent(new window.Event("input", { bubbles: true })));
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["secret"], "brief.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(uploadSignal?.aborted).toBe(false);
    expect(editor.innerHTML).not.toContain("draft-brief.pdf");
    expect(editor.innerHTML).not.toContain("blob:brief.pdf");

    const host = editor.querySelector("[data-prompt-atom-host]");
    if (!host) throw new Error("missing atom host");
    window.getSelection = (() => ({
      rangeCount: 1,
      isCollapsed: false,
      anchorNode: editor,
      focusNode: editor,
      anchorOffset: 0,
      focusOffset: editor.childNodes.length,
      getRangeAt: () => ({
        commonAncestorContainer: editor,
        intersectsNode: (node: Node) => node === host,
      }),
    })) as typeof window.getSelection;
    await act(async () => {
      editor.dispatchEvent(new window.Event("cut", { bubbles: true, cancelable: true }));
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });

    expect(uploadSignal?.aborted).toBe(true);
    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("0");
    expect(editor.querySelector("[data-prompt-atom-host]")).toBeNull();

    editor.replaceChildren();
    await act(async () => editor.dispatchEvent(new window.Event("input", { bubbles: true })));
    await act(async () => editor.dispatchEvent(undoEvent(window)));
    expect(editor.textContent).toBe("AB");
    expect(editor.querySelector("[data-prompt-atom-host]")).toBeNull();
    expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("0");

    await act(async () => root.unmount());
  });

  // React's controlled-textarea onChange does not fire from linkedom-dispatched
  // input events, so these submit through the attachment-only path (same flow
  // the eager-upload test uses) — the sendText → sendMessage call under test is
  // identical for typed text and attachment-only sends.
  async function submitAttachmentOnly(
    videoContext?: {
      videoProjectId: string;
      nodeId?: string;
      nodeType?: "text_input" | "image_input" | "image_generation" | "video_generation" | "clip_sequence";
      assetId?: string;
    },
    prepareVideoContext?: () => Promise<{
      videoProjectId: string;
      nodeId?: string;
      nodeType?: "text_input" | "image_input" | "image_generation" | "video_generation" | "clip_sequence";
      assetId?: string;
    } | null>,
    agent: {
      provider: "claude" | "opencode";
      model: "claude-opus-4-8[1m]" | "moonshotai/kimi-k3";
      videoModel?: "bytedance/seedance-2.0-fast";
      reasoningEffort: "low" | "medium";
    } = {
      provider: "claude",
      model: "claude-opus-4-8[1m]",
      reasoningEffort: "medium",
    },
    onSent?: (result: { messageId: string; idempotencyKey?: string; sentAtMs?: number }) => void,
    artifactContext?: {
      bundleRoot: string;
      activeFile: string;
    },
  ): Promise<void> {
    sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-1", queued: false });
    uploadFileToProjectImpl = () =>
      Promise.resolve({ id: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf" });
    const { root, container, window } = setupDom();

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId="project-1"
          provider={agent.provider}
          model={agent.model}
          favoriteModel="claude-opus-4-8[1m]"
          {...(agent.videoModel ? { videoModel: agent.videoModel } : {})}
          reasoningEffort={agent.reasoningEffort}
          onModelChange={() => {}}
          {...(artifactContext ? { artifactContext } : {})}
          {...(onSent ? { onSent } : {})}
          {...(videoContext ? { videoContext } : {})}
          {...(prepareVideoContext ? { prepareVideoContext } : {})}
        />,
      );
    });

    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => root.unmount());
  }

  test("threads the Video Studio selection context into sendMessage", async () => {
    const videoContext = {
      videoProjectId: "vp-1",
      nodeId: "node-1",
      nodeType: "video_generation" as const,
    };
    await submitAttachmentOnly(videoContext);

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).toMatchObject({ taskId: "task-1", videoContext });
  });

  test("omits the ambient video model from an ordinary sendMessage call", async () => {
    await submitAttachmentOnly(undefined, undefined, {
      provider: "claude",
      model: "claude-opus-4-8[1m]",
      videoModel: "bytedance/seedance-2.0-fast",
      reasoningEffort: "medium",
    });

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).toMatchObject({ taskId: "task-1" });
    expect(sendMessageCalls[0]).not.toHaveProperty("videoModel");
  });

  test("threads the selected video model with structured Video Studio context", async () => {
    await submitAttachmentOnly({ videoProjectId: "vp-1", nodeId: "node-1", nodeType: "video_generation" }, undefined, {
      provider: "claude",
      model: "claude-opus-4-8[1m]",
      videoModel: "bytedance/seedance-2.0-fast",
      reasoningEffort: "medium",
    });

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).toMatchObject({
      taskId: "task-1",
      videoModel: "bytedance/seedance-2.0-fast",
      videoContext: { videoProjectId: "vp-1", nodeId: "node-1", nodeType: "video_generation" },
    });
  });

  test("omits videoContext from sendMessage when no selection is set", async () => {
    await submitAttachmentOnly();

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).not.toHaveProperty("videoContext");
  });

  test("threads artifact context into sendMessage and omits it when no preview is open", async () => {
    const artifactContext = {
      bundleRoot: "sales-deck",
      activeFile: "sales-deck/slides/slide-01/index.html",
    };
    await submitAttachmentOnly(undefined, undefined, undefined, undefined, artifactContext);

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).toMatchObject({ taskId: "task-1", artifactContext });

    sendMessageCalls.length = 0;
    await submitAttachmentOnly();
    expect(sendMessageCalls[0]).not.toHaveProperty("artifactContext");
  });

  test("sends Kimi with its effective fixed Max effort", async () => {
    await submitAttachmentOnly(undefined, undefined, {
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      reasoningEffort: "low",
    });

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).toMatchObject({
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      reasoningEffort: "xhigh",
    });
  });

  test("old handoff URLs send canonical messages without legacy context and preserve project-less canvas preparation", async () => {
    const original = useVideoStudioStore.getState();
    const flush = mock(async () => {
      useVideoStudioStore.setState({ graphRevision: 8 });
    });
    const route = readAgentV2RouteState(
      new URLSearchParams("view=video&video=vp-1&shot=shot-1&node_type=video_generation&asset=take-1&handoff=agent"),
    );
    function resolveContext(canonicalProjectId: string | null) {
      let context!: ReturnType<typeof useAgentVideoContext>;
      function Context() {
        context = useAgentVideoContext(canonicalProjectId, route);
        return null;
      }
      renderToString(<Context />);
      return context;
    }
    try {
      useVideoStudioStore.setState({ projectId: "vp-1", graphRevision: 7, flush });
      const canonical = resolveContext("vp-1");
      await submitAttachmentOnly(canonical.promptVideoContext ?? undefined, canonical.prepareVideoContext);
      expect(sendMessageCalls).toHaveLength(1);
      expect(sendMessageCalls[0]).not.toHaveProperty("videoContext");
      expect(flush).not.toHaveBeenCalled();

      sendMessageCalls.length = 0;
      const legacy = resolveContext(null);
      await submitAttachmentOnly(legacy.promptVideoContext ?? undefined, legacy.prepareVideoContext);
      expect(flush).toHaveBeenCalledTimes(1);
      expect(sendMessageCalls).toHaveLength(1);
      expect(sendMessageCalls[0]?.videoContext).toEqual({
        videoProjectId: "vp-1",
        graphRevision: 8,
        nodeId: "shot-1",
        nodeType: "video_generation",
        assetId: "take-1",
      });
    } finally {
      useVideoStudioStore.setState(original, true);
    }
  });

  test("uses the context returned by the pre-send canvas barrier", async () => {
    const routeContext = {
      videoProjectId: "vp-1",
      nodeId: "shot-1",
      nodeType: "video_generation" as const,
      assetId: "take-before-flush",
    };
    const preparedContext = { ...routeContext, assetId: "take-after-flush" };
    const prepareVideoContext = mock(async () => preparedContext);

    await submitAttachmentOnly(routeContext, prepareVideoContext);

    expect(prepareVideoContext).toHaveBeenCalledTimes(1);
    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).toMatchObject({ taskId: "task-1", videoContext: preparedContext });
  });

  test("stores prepared Video Studio context on a queued prompt without preparing again on drain", async () => {
    let turnStarted = false;
    sendMessageImpl = () => {
      if (turnStarted) return Promise.resolve({ sessionId: "session-1", messageId: "message-1", queued: false });
      turnStarted = true;
      return Promise.reject(turnNotStartedConflict());
    };
    uploadFileToProjectImpl = () =>
      Promise.resolve({ id: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf" });
    const { root, container, window } = setupDom();
    const queuedContext = {
      videoProjectId: "vp-1",
      nodeId: "shot-1",
      nodeType: "video_generation" as const,
      assetId: "take-1",
    };
    const laterContext = {
      videoProjectId: "vp-1",
      nodeId: "shot-2",
      nodeType: "video_generation" as const,
      assetId: "take-2",
    };
    const preparedContext = { ...queuedContext, assetId: "take-1-after-flush" };
    const prepareAtEnqueue = mock(async () => preparedContext);
    const prepareAfterSelectionChange = mock(async () => laterContext);
    const queuedArtifactContext = {
      bundleRoot: "decks/first",
      activeFile: "decks/first/slides/slide-01/index.html",
    };
    const laterArtifactContext = {
      bundleRoot: "decks/second",
      activeFile: "decks/second/slides/slide-02/index.html",
    };
    const renderPrompt = (
      running: boolean,
      videoContext: typeof queuedContext,
      prepareVideoContext: () => Promise<typeof queuedContext | null>,
      artifactContext: typeof queuedArtifactContext,
    ) => (
      <AgentPromptBar
        taskId="task-1"
        projectId="project-1"
        provider="claude"
        model="claude-opus-4-8[1m]"
        favoriteModel="claude-opus-4-8[1m]"
        reasoningEffort="medium"
        onModelChange={() => {}}
        running={running}
        artifactContext={artifactContext}
        videoContext={videoContext}
        prepareVideoContext={prepareVideoContext}
      />
    );

    await act(async () => {
      root.render(renderPrompt(true, queuedContext, prepareAtEnqueue, queuedArtifactContext));
    });
    const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
      (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
    );
    if (!promptInput) throw new Error("missing prompt file input");
    Object.defineProperty(promptInput, "files", {
      configurable: true,
      value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
    });
    await act(async () => {
      promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(sendMessageCalls).toHaveLength(1);
    expect(container.textContent).toContain("1 queued for next turn");
    expect(prepareAtEnqueue).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(renderPrompt(false, laterContext, prepareAfterSelectionChange, laterArtifactContext));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendMessageCalls).toHaveLength(2);
    expect(sendMessageCalls[1]).toMatchObject({
      taskId: "task-1",
      videoContext: preparedContext,
      artifactContext: queuedArtifactContext,
    });
    expect(prepareAfterSelectionChange).toHaveBeenCalledTimes(0);
    await act(async () => root.unmount());
  });

  describe("a message sent while the agent works", () => {
    const renderRunningPrompt = (running: boolean, stopping = false) => (
      <AgentPromptBar
        taskId="task-queued"
        projectId="project-1"
        provider="claude"
        model="claude-opus-4-8[1m]"
        favoriteModel="claude-opus-4-8[1m]"
        reasoningEffort="medium"
        onModelChange={() => {}}
        running={running}
        stopping={stopping}
      />
    );

    async function typeAndSubmit(container: HTMLElement, window: Window, text: string): Promise<void> {
      const editor = container.querySelector<HTMLElement>(
        '[data-prompt-composer-editor][aria-label="Message the agent"]',
      );
      if (!editor) throw new Error("missing composer editor");
      await act(async () => {
        editor.replaceChildren(window.document.createTextNode(text));
        editor.dispatchEvent(new window.Event("input", { bubbles: true }));
      });
      await act(async () => {
        container.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
    }

    /** What the worker last wrote to the chat, as the conversation store holds it. */
    const setConversation = (items: Array<Record<string, unknown>>) =>
      act(async () => {
        useTaskConversationStore.setState({
          tasks: { "task-queued": { items } } as unknown as ReturnType<
            typeof useTaskConversationStore.getState
          >["tasks"],
        });
      });

    afterEach(() => {
      useTaskConversationStore.setState({ tasks: {} });
    });

    test("is handed to the server at once and stays read-only until its turn starts", async () => {
      sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-queued", queued: true });
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderRunningPrompt(true));
      });

      await typeAndSubmit(container, window, "Then make the header blue");

      expect(sendMessageCalls).toHaveLength(1);
      expect(sendMessageCalls[0]).toMatchObject({ taskId: "task-queued", content: "Then make the header blue" });
      expect(container.textContent).toContain("1 queued for next turn");
      expect(container.querySelector('[aria-label="Queued messages"]')?.textContent).toContain(
        "Then make the header blue",
      );
      expect(container.querySelector('[aria-label="Queued message 1"]')).toBeNull();
      expect(container.querySelector('[aria-label="Delete queued message 1"]')).toBeNull();

      // The turn ends; the message stays listed until the worker starts it.
      await act(async () => {
        root.render(renderRunningPrompt(false));
      });
      expect(container.querySelector('[aria-label="Queued messages"]')).not.toBeNull();
      expect(sendMessageCalls).toHaveLength(1);

      await setConversation([
        { id: "lifecycle-idle", type: "lifecycle", status: "idle" },
        { id: "message-queued", type: "message", role: "user" },
      ]);
      expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
      expect(container.textContent).not.toContain("queued for next turn");
      await act(async () => root.unmount());
    });

    test("comes back into the composer when Stop cancels it", async () => {
      sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-queued", queued: true });
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderRunningPrompt(true));
      });
      await typeAndSubmit(container, window, "Then make the header blue");
      expect(container.querySelector('[aria-label="Queued messages"]')).not.toBeNull();

      await act(async () => {
        root.render(renderRunningPrompt(true, true));
      });
      await setConversation([{ id: "lifecycle-stopped", type: "lifecycle", status: "interrupted" }]);

      expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
      expect(
        container.querySelector('[data-prompt-composer-editor][aria-label="Message the agent"]')?.textContent,
      ).toContain("Then make the header blue");
      await act(async () => root.unmount());
    });

    test("hands back a cancelled message's attachment with its text", async () => {
      sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-queued", queued: true });
      uploadFileToProjectImpl = () =>
        Promise.resolve({ id: "uploaded-brief", name: "brief.pdf", mimeType: "application/pdf" });
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderRunningPrompt(true));
      });
      const promptInput = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="file"]')).find(
        (input) => input.multiple && !input.hasAttribute("webkitdirectory"),
      );
      if (!promptInput) throw new Error("missing prompt file input");
      Object.defineProperty(promptInput, "files", {
        configurable: true,
        value: [new File(["brief"], "brief.pdf", { type: "application/pdf" })],
      });
      await act(async () => {
        promptInput.dispatchEvent(new window.Event("change", { bubbles: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("1");

      await typeAndSubmit(container, window, "Use this brief");
      expect(sendMessageCalls).toHaveLength(1);
      expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("0");

      await act(async () => {
        root.render(renderRunningPrompt(true, true));
      });
      await setConversation([{ id: "lifecycle-stopped", type: "lifecycle", status: "interrupted" }]);

      expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
      expect(
        container.querySelector('[data-prompt-composer-editor][aria-label="Message the agent"]')?.textContent,
      ).toContain("Use this brief");
      expect(container.querySelector('[data-testid="prompt-attachment-count"]')?.textContent).toBe("1");
      await act(async () => root.unmount());
    });

    test("a Stop pressed while the message is being sent waits for the answer, then hands it back", async () => {
      let answer!: (value: { sessionId: string; messageId: string; queued: boolean }) => void;
      sendMessageImpl = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      const onStop = mock(() => {});
      const renderWithStop = (stopping: boolean) => (
        <AgentPromptBar
          taskId="task-queued"
          projectId="project-1"
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          reasoningEffort="medium"
          onModelChange={() => {}}
          running
          stopping={stopping}
          onStop={onStop}
        />
      );
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderWithStop(false));
      });
      await typeAndSubmit(container, window, "Then make the header blue");
      expect(sendMessageCalls).toHaveLength(1);

      const pause = container.querySelector<HTMLButtonElement>('button[aria-label="Pause agent"]');
      if (!pause) throw new Error("missing pause button");
      await act(async () => {
        pause.click();
      });
      // The server may already hold the message; the Stop goes out once it says so.
      expect(onStop).not.toHaveBeenCalled();
      expect(container.querySelector('button[aria-label="Pausing agent"]')).not.toBeNull();

      await act(async () => {
        answer({ sessionId: "session-1", messageId: "message-queued", queued: true });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onStop).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[aria-label="Queued messages"]')?.textContent).toContain(
        "Then make the header blue",
      );

      await act(async () => {
        root.render(renderWithStop(true));
      });
      await setConversation([{ id: "lifecycle-stopped", type: "lifecycle", status: "interrupted" }]);

      expect(container.querySelector('[aria-label="Queued messages"]')).toBeNull();
      expect(
        container.querySelector('[data-prompt-composer-editor][aria-label="Message the agent"]')?.textContent,
      ).toContain("Then make the header blue");
      await act(async () => root.unmount());
    });

    test("keeps a message sent after Stop listed, because that Stop does not cancel it", async () => {
      let next = 0;
      sendMessageImpl = () => {
        next += 1;
        return Promise.resolve({ sessionId: "session-1", messageId: `message-${next}`, queued: true });
      };
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderRunningPrompt(true));
      });
      await typeAndSubmit(container, window, "Queued before Stop");
      await act(async () => {
        root.render(renderRunningPrompt(true, true));
      });
      await typeAndSubmit(container, window, "Sent after Stop");

      await setConversation([{ id: "lifecycle-stopped", type: "lifecycle", status: "interrupted" }]);
      await act(async () => {
        root.render(renderRunningPrompt(false));
      });

      const queued = container.querySelector('[aria-label="Queued messages"]')?.textContent ?? "";
      expect(queued).toContain("Sent after Stop");
      expect(queued).not.toContain("Queued before Stop");
      const editorText =
        container.querySelector('[data-prompt-composer-editor][aria-label="Message the agent"]')?.textContent ?? "";
      expect(editorText).toContain("Queued before Stop");
      expect(editorText).not.toContain("Sent after Stop");
      await act(async () => root.unmount());
    });

    test("stays listed when a Studio update interrupts the turn, because it still runs", async () => {
      sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-queued", queued: true });
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderRunningPrompt(true));
      });
      await typeAndSubmit(container, window, "Then make the header blue");

      await setConversation([{ id: "lifecycle-restart", type: "lifecycle", status: "interrupted" }]);
      await act(async () => {
        root.render(renderRunningPrompt(false));
      });

      expect(container.querySelector('[aria-label="Queued messages"]')?.textContent).toContain(
        "Then make the header blue",
      );
      expect(
        container.querySelector('[data-prompt-composer-editor][aria-label="Message the agent"]')?.textContent,
      ).not.toContain("Then make the header blue");
      await act(async () => root.unmount());
    });

    test("waits behind a message this screen still holds", async () => {
      sendMessageImpl = () => Promise.reject(turnNotStartedConflict());
      const { root, container, window } = setupDom();
      await act(async () => {
        root.render(renderRunningPrompt(true));
      });

      await typeAndSubmit(container, window, "First");
      expect(sendMessageCalls).toHaveLength(1);
      sendMessageImpl = () => Promise.resolve({ sessionId: "session-1", messageId: "message-second", queued: true });
      await typeAndSubmit(container, window, "Second");

      expect(sendMessageCalls).toHaveLength(1);
      expect(container.textContent).toContain("2 queued for next turn");
      await act(async () => root.unmount());
    });
  });

  test("generates one logical Idempotency-Key and exposes it with the persisted message", async () => {
    const sent: Array<{ messageId: string; idempotencyKey?: string; sentAtMs?: number }> = [];
    await submitAttachmentOnly(undefined, undefined, undefined, (result) => sent.push(result));

    expect(sendMessageCalls).toHaveLength(1);
    expect(sendMessageCalls[0]).not.toHaveProperty("idempotencyKey");
    expect(sendMessageOptionsCalls[0]?.idempotencyKey).toBeString();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      messageId: "message-1",
      idempotencyKey: sendMessageOptionsCalls[0]?.idempotencyKey,
      sentAtMs: expect.any(Number),
    });
  });

  test("queues staged comments while the agent is running", async () => {
    const { root, container, window } = setupDom();
    commentStoreState.staged = { "task-1": ["comment-1", "comment-2"] };
    const sent: Array<{ queued: boolean; content: string }> = [];

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId={null}
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          imageModel="gpt-image-1"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onFavoriteModelChange={() => {}}
          onReasoningEffortChange={() => {}}
          onSent={(result) => sent.push({ queued: result.queued, content: result.content })}
          running
        />,
      );
    });

    const form = container.querySelector("form");
    if (!form) throw new Error("missing form");
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    expect(sendCommentsToAICalls).toHaveLength(0);
    expect(container.textContent).toContain("1 queued for next turn");

    await act(async () => {
      root.render(
        <AgentPromptBar
          taskId="task-1"
          projectId={null}
          provider="claude"
          model="claude-opus-4-8[1m]"
          favoriteModel="claude-opus-4-8[1m]"
          imageModel="gpt-image-1"
          reasoningEffort="medium"
          onModelChange={() => {}}
          onFavoriteModelChange={() => {}}
          onReasoningEffortChange={() => {}}
          onSent={(result) => sent.push({ queued: result.queued, content: result.content })}
          running={false}
        />,
      );
      await Promise.resolve();
    });

    expect(sendCommentsToAICalls).toEqual([
      {
        taskId: "task-1",
        commentIds: ["comment-1", "comment-2"],
        input: { provider: "claude" },
      },
    ]);
    expect(commentStoreState.clearStagedCalls).toEqual(["task-1"]);
    expect(sent).toEqual([{ queued: false, content: "" }]);

    await act(async () => {
      root.unmount();
    });
  });
});

// `waitForTaskSessionToStop` and `handlePauseRunningAgent` live inside
// ui/src/pages/ProjectCanvasPage.tsx — `waitForTaskSessionToStop` is module-
// local (not exported) and `handlePauseRunningAgent` is closed over the page's
// useCallback. Testing them today would require either modifying the source to
// export the helper (out of scope for this coverage pass) or rendering the
// full ~800-line page with its task/project/agent stores stubbed — fragile and
// orthogonal to what PR #392 actually shipped. Backend pause behaviour is
// already covered by the API client / lifecycle / task-status-mapping tests.
