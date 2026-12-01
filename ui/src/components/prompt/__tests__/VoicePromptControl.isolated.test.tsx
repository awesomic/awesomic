import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PromptComposerEditorHandle } from "../PromptComposerEditor";

// mock.module is process-global. Isolate the voice hook stub so the lifecycle
// suite continues to exercise the real hook in the shared test process.
let transcriptSink: ((transcript: string) => void) | null = null;
let mockStatus = "idle";
let mockElapsedSeconds = 7;
let mockHasRetainedRecording = false;
const retryMock = mock(() => {});
const discardMock = mock(() => {});
const startMock = mock(async () => {});
const stopMock = mock(() => {});
const cancelMock = mock(() => {});
mock.module(new URL("../use-prompt-voice-input.ts", import.meta.url).pathname, () => ({
  usePromptVoiceInput: ({ onTranscript }: { onTranscript: (transcript: string) => void }) => {
    transcriptSink = onTranscript;
    return {
      status: mockStatus,
      elapsedSeconds: mockElapsedSeconds,
      hasRetainedRecording: mockHasRetainedRecording,
      retry: retryMock,
      discard: discardMock,
      audioInputLevel: 0,
      analyser: null,
      selectedAudioInputDeviceId: null,
      audioInputDevices: [],
      audioInputPreviewError: null,
      start: startMock,
      stop: stopMock,
      cancel: cancelMock,
      selectAudioInputDevice: () => {},
      startAudioInputPreview: async () => {},
      stopAudioInputPreview: () => {},
    };
  },
}));
const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
const Button = ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
  <button {...props}>{children}</button>
);
let isMobileFlag = false;
mock.module("@/components/ui", () => ({
  Button,
  useIsMobile: () => isMobileFlag,
  DropdownMenu: Pass,
  DropdownMenuContent: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-testid="voice-device-menu" className={className}>
      {children}
    </div>
  ),
  DropdownMenuRadioGroup: Pass,
  DropdownMenuRadioItem: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-testid="voice-device-item" className={className}>
      {children}
    </div>
  ),
  DropdownMenuSeparator: Pass,
  DropdownMenuTrigger: Pass,
  Tooltip: Pass,
  TooltipContent: Pass,
  TooltipTrigger: Pass,
}));

const { VoicePromptControl } = await import("../VoicePromptControl");
let root: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  transcriptSink = null;
  mockStatus = "idle";
  mockElapsedSeconds = 7;
  mockHasRetainedRecording = false;
  retryMock.mockClear();
  discardMock.mockClear();
  isMobileFlag = false;
  startMock.mockClear();
  stopMock.mockClear();
  cancelMock.mockClear();
});

function mountControl() {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
  });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  const composerRef = createRef<PromptComposerEditorHandle>();
  composerRef.current = {
    focus: () => {},
    focusAfterDocumentChange: () => {},
    getSelection: () => ({ start: 1, end: 1, afterAtomId: "file-1" }),
  };
  return { window, container, composerRef };
}

test("preserves the editor atom affinity when voice transcription starts", async () => {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
  });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  const composerRef = createRef<PromptComposerEditorHandle>();
  composerRef.current = {
    focus: () => {},
    focusAfterDocumentChange: () => {},
    getSelection: () => ({ start: 1, end: 1, afterAtomId: "file-1" }),
  };
  const transcriptCalls: unknown[] = [];
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <VoicePromptControl
        composerRef={composerRef}
        onTranscriptAtSelection={(transcript, selection) => transcriptCalls.push({ transcript, selection })}
      />,
    );
  });
  const button = container.querySelector<HTMLButtonElement>('button[aria-label="Use voice input"]');
  if (!button) throw new Error("missing voice button");
  await act(async () => {
    button.dispatchEvent(new window.Event("click", { bubbles: true }));
    await Promise.resolve();
  });
  transcriptSink?.("dictated");

  expect(startMock).toHaveBeenCalledTimes(1);
  expect(transcriptCalls).toEqual([{ transcript: "dictated", selection: { start: 1, end: 1, afterAtomId: "file-1" } }]);
});

test("recording state renders cancel + stop-and-transcribe controls wired to the hook", async () => {
  mockStatus = "recording";
  const { window, container, composerRef } = mountControl();
  root = createRoot(container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={composerRef} onTranscriptAtSelection={() => {}} />);
  });

  const cancel = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel recording"]');
  const stop = container.querySelector<HTMLButtonElement>('button[aria-label="Stop and transcribe"]');
  expect(cancel).toBeTruthy();
  expect(stop).toBeTruthy();
  // The idle mic + mic-selector are gone while recording.
  expect(container.querySelector('button[aria-label="Use voice input"]')).toBeNull();

  await act(async () => {
    stop?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await act(async () => {
    cancel?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  expect(stopMock).toHaveBeenCalledTimes(1);
  expect(cancelMock).toHaveBeenCalledTimes(1);
});

test("the recording timer reads past two minutes and turns to the warning color in the last 30 seconds", async () => {
  mockStatus = "recording";
  mockElapsedSeconds = 125;
  const { container, composerRef } = mountControl();
  root = createRoot(container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={composerRef} onTranscriptAtSelection={() => {}} />);
  });
  let timer = container.querySelector('[role="timer"]');
  expect(timer?.textContent).toBe("2:05");
  expect(timer?.getAttribute("aria-label")).toBe("Recording, 2:05 elapsed");
  expect(timer?.className).toContain("text-muted-foreground");
  expect(timer?.hasAttribute("data-near-limit")).toBe(false);

  mockElapsedSeconds = 575;
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={composerRef} onTranscriptAtSelection={() => {}} />);
  });
  timer = container.querySelector('[role="timer"]');
  expect(timer?.textContent).toBe("9:35");
  expect(timer?.getAttribute("aria-label")).toBe("Recording, 9:35 elapsed, stops in 25 seconds");
  expect(timer?.className).toContain("text-warning");
  expect(timer?.hasAttribute("data-near-limit")).toBe(true);
});

test("a kept recording offers Try again and Discard instead of the microphone", async () => {
  mockStatus = "error";
  mockHasRetainedRecording = true;
  const { window, container, composerRef } = mountControl();
  root = createRoot(container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={composerRef} onTranscriptAtSelection={() => {}} />);
  });

  expect(container.querySelector('[data-voice-status="kept"]')?.textContent).toContain("Recording kept");
  expect(container.querySelector('button[aria-label="Use voice input"]')).toBeNull();
  const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
  const discard = container.querySelector<HTMLButtonElement>('button[aria-label="Discard recording"]');
  await act(async () => {
    retry?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await act(async () => {
    discard?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });

  expect(retryMock).toHaveBeenCalledTimes(1);
  expect(discardMock).toHaveBeenCalledTimes(1);
  expect(startMock).not.toHaveBeenCalled();
});

test("Try again lands the transcript at the caret as it is now, not where it was before the take", async () => {
  const { window, container, composerRef } = mountControl();
  let caret = { start: 1, end: 1 };
  composerRef.current = { focus: () => {}, focusAfterDocumentChange: () => {}, getSelection: () => caret };
  const transcriptCalls: unknown[] = [];
  const render = () =>
    root?.render(
      <VoicePromptControl
        composerRef={composerRef}
        onTranscriptAtSelection={(transcript, selection) => transcriptCalls.push({ transcript, selection })}
      />,
    );
  root = createRoot(container);
  await act(async () => render());
  await act(async () => {
    container
      .querySelector<HTMLButtonElement>('button[aria-label="Use voice input"]')
      ?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });

  // The transcription failed and the user edited the text before trying again.
  mockStatus = "error";
  mockHasRetainedRecording = true;
  caret = { start: 12, end: 15 };
  await act(async () => render());
  const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
  await act(async () => {
    retry?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  transcriptSink?.("dictated");

  expect(retryMock).toHaveBeenCalledTimes(1);
  expect(transcriptCalls).toEqual([{ transcript: "dictated", selection: { start: 12, end: 15 } }]);
});

test("on mobile keeps the microphone selector for shared callers and drops it only when hidden", async () => {
  isMobileFlag = true;

  // Shared callers (e.g. AgentPromptBar) must not lose the mic picker on mobile.
  let ui = mountControl();
  root = createRoot(ui.container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={ui.composerRef} onTranscriptAtSelection={() => {}} />);
  });
  expect(ui.container.querySelector("[data-voice-input-selector]")).toBeTruthy();
  await act(async () => root?.unmount());
  root = null;

  // The new-chat composer opts into the single-mic layout.
  ui = mountControl();
  root = createRoot(ui.container);
  await act(async () => {
    root?.render(
      <VoicePromptControl composerRef={ui.composerRef} onTranscriptAtSelection={() => {}} hideDeviceSelector />,
    );
  });
  expect(ui.container.querySelector("[data-voice-input-selector]")).toBeNull();
  expect(ui.container.querySelector('button[aria-label="Use voice input"]')).toBeTruthy();
});

test("keeps the microphone menu at its default size unless the chat asks for the large one", async () => {
  isMobileFlag = true;

  // Recents and every other caller that passes no size keep the original menu.
  let ui = mountControl();
  root = createRoot(ui.container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={ui.composerRef} onTranscriptAtSelection={() => {}} />);
  });
  let menu = ui.container.querySelector<HTMLElement>('[data-testid="voice-device-menu"]');
  let item = ui.container.querySelector<HTMLElement>('[data-testid="voice-device-item"]');
  expect(menu?.className).toContain("w-52");
  expect(menu?.className).not.toContain("w-65");
  expect(item?.className ?? "").not.toContain("text-sm");
  await act(async () => root?.unmount());
  root = null;

  // The in-chat composer opts into the large menu.
  ui = mountControl();
  root = createRoot(ui.container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={ui.composerRef} onTranscriptAtSelection={() => {}} menuSize="lg" />);
  });
  menu = ui.container.querySelector<HTMLElement>('[data-testid="voice-device-menu"]');
  item = ui.container.querySelector<HTMLElement>('[data-testid="voice-device-item"]');
  expect(menu?.className).toContain("w-65");
  expect(menu?.className).not.toContain("w-52");
  expect(item?.className).toContain("text-sm");
});

test("on mobile scopes the full-width recording layout to the new-chat composer", async () => {
  isMobileFlag = true;
  mockStatus = "recording";

  // Shared callers keep the compact row — no full-width take that could
  // overflow a shrink-0 toolbar (e.g. AgentPromptBar).
  let ui = mountControl();
  root = createRoot(ui.container);
  await act(async () => {
    root?.render(<VoicePromptControl composerRef={ui.composerRef} onTranscriptAtSelection={() => {}} />);
  });
  let row = ui.container.querySelector<HTMLElement>('[data-voice-status="recording"]');
  expect(row?.className).not.toContain("w-full");
  await act(async () => root?.unmount());
  root = null;

  // The new-chat composer opts into the full-width take.
  ui = mountControl();
  root = createRoot(ui.container);
  await act(async () => {
    root?.render(
      <VoicePromptControl composerRef={ui.composerRef} onTranscriptAtSelection={() => {}} hideDeviceSelector />,
    );
  });
  row = ui.container.querySelector<HTMLElement>('[data-voice-status="recording"]');
  expect(row?.className).toContain("w-full");
});

test("the new-chat row-wide take: cancel, timer and waveform, then a round confirm where Send was", async () => {
  isMobileFlag = true;
  mockStatus = "recording";
  const { window, container, composerRef } = mountControl();
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <VoicePromptControl
        composerRef={composerRef}
        onTranscriptAtSelection={() => {}}
        hideDeviceSelector
        recordingBar
      />,
    );
  });

  const bar = container.querySelector<HTMLElement>("[data-voice-recording-bar]");
  expect(bar?.getAttribute("data-voice-status")).toBe("recording");
  expect(bar?.className).toContain("w-full");
  const controls = Array.from(bar?.children ?? []);
  // Left to right: cancel, the live dot, the timer, the waveform, the confirm.
  expect(controls.map((el) => el.tagName.toLowerCase())).toEqual(["button", "span", "span", "canvas", "button"]);
  const cancel = controls[0] as HTMLButtonElement;
  const confirm = controls[4] as HTMLButtonElement;
  expect(cancel.getAttribute("aria-label")).toBe("Cancel recording");
  // The mic's slot styling (44px on Recents) and Send's round 44px shape.
  expect(cancel.hasAttribute("data-composer-icon-action")).toBe(true);
  expect(confirm.getAttribute("aria-label")).toBe("Stop and transcribe");
  expect(confirm.className).toContain("size-11!");
  expect(confirm.disabled).toBe(false);
  expect(bar?.querySelector('[role="timer"]')?.textContent).toBe("0:07");

  await act(async () => {
    confirm.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  await act(async () => {
    cancel.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  expect(stopMock).toHaveBeenCalledTimes(1);
  expect(cancelMock).toHaveBeenCalledTimes(1);
});

test("the phone row-wide take warns in the last 30 seconds like the desktop timer", async () => {
  isMobileFlag = true;
  mockStatus = "recording";
  mockElapsedSeconds = 570;
  const { container, composerRef } = mountControl();
  root = createRoot(container);
  const render = () =>
    root?.render(
      <VoicePromptControl
        composerRef={composerRef}
        onTranscriptAtSelection={() => {}}
        hideDeviceSelector
        recordingBar
      />,
    );
  await act(async () => render());
  let timer = container.querySelector('[data-voice-recording-bar] [role="timer"]');
  expect(timer?.textContent).toBe("9:30");
  expect(timer?.getAttribute("aria-label")).toBe("Recording, 9:30 elapsed, stops in 30 seconds");
  expect(timer?.className).toContain("text-warning");

  mockElapsedSeconds = 599;
  await act(async () => render());
  timer = container.querySelector('[data-voice-recording-bar] [role="timer"]');
  expect(timer?.textContent).toBe("9:59");
  expect(timer?.getAttribute("aria-label")).toBe("Recording, 9:59 elapsed, stops in 1 second");
  expect(timer?.className).toContain("text-warning");
  expect(timer?.hasAttribute("data-near-limit")).toBe(true);
});

test("the row-wide take stays one bar while transcribing and while the microphone is requested", async () => {
  isMobileFlag = true;
  mockStatus = "transcribing";
  const { window, container, composerRef } = mountControl();
  root = createRoot(container);
  const render = () =>
    root?.render(
      <VoicePromptControl
        composerRef={composerRef}
        onTranscriptAtSelection={() => {}}
        hideDeviceSelector
        recordingBar
      />,
    );
  await act(async () => render());

  let bar = container.querySelector<HTMLElement>("[data-voice-recording-bar]");
  expect(bar?.getAttribute("data-voice-status")).toBe("transcribing");
  expect(bar?.querySelector('[role="status"]')?.textContent).toContain("Transcribing…");
  const cancel = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel transcription"]');
  const busy = container.querySelector<HTMLButtonElement>('button[aria-label="Transcribing"]');
  // Greyed with a spinner, as Send is while it sends; nothing to stop any more.
  expect(busy?.disabled).toBe(true);
  expect(busy?.querySelector(".animate-spin")).toBeTruthy();
  await act(async () => {
    cancel?.dispatchEvent(new window.Event("click", { bubbles: true }));
  });
  expect(cancelMock).toHaveBeenCalledTimes(1);

  mockStatus = "requesting_permission";
  await act(async () => render());
  bar = container.querySelector<HTMLElement>("[data-voice-recording-bar]");
  expect(bar?.getAttribute("data-voice-status")).toBe("requesting_permission");
  expect(container.querySelector('button[aria-label="Cancel microphone request"]')).toBeTruthy();
  expect(container.querySelector<HTMLButtonElement>('button[aria-label="Stop and transcribe"]')?.disabled).toBe(true);
});

test("hosts without the row-wide take keep their own recording layout", async () => {
  isMobileFlag = true;
  mockStatus = "recording";
  const { container, composerRef } = mountControl();
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <VoicePromptControl composerRef={composerRef} onTranscriptAtSelection={() => {}} hideDeviceSelector />,
    );
  });
  expect(container.querySelector("[data-voice-recording-bar]")).toBeNull();
  expect(container.querySelector("canvas")).toBeNull();
  expect(container.querySelector('[data-voice-status="recording"]')).toBeTruthy();
});
