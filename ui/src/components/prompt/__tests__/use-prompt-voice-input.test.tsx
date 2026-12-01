import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { STORAGE_KEYS } from "../../../lib/storage-keys";
import { makeStorage } from "../../../test-utils/storage-polyfill";

type TranscribeOptions = { signal?: AbortSignal; idempotencyKey?: string };
let transcribeImpl: (_audio: Blob, options: TranscribeOptions) => Promise<unknown> = () => new Promise(() => {});
const transcribeAudioMock = mock((audio: Blob, options: TranscribeOptions) => transcribeImpl(audio, options));
mock.module(new URL("../../../api/audio-transcription.ts", import.meta.url).pathname, () => ({
  transcribeAudio: transcribeAudioMock,
}));

const { useAuthStore } = await import("../../../stores/auth-store");
const {
  KEPT_RECORDING_OWNER_CHANGED_MESSAGE,
  MICROPHONE_RECORDING_GAIN,
  TRANSCRIPTION_FAILED_KEPT_MESSAGE,
  describeTranscriptionFailure,
  usePromptVoiceInput,
} = await import("../use-prompt-voice-input");
const { MAX_PROMPT_RECORDING_SECONDS, PROMPT_RECORDING_AUDIO_BITS_PER_SECOND } = await import(
  "../voice-recording-limits"
);

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;
const originalNavigator = globalThis.navigator;
const originalMediaRecorder = globalThis.MediaRecorder;
const originalLocalStorage = globalThis.localStorage;

const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
Object.assign(globalThis, { window, document: window.document });
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let trackStopCount = 0;
const stream = {
  getTracks: () => [{ stop: () => trackStopCount++ }],
} as unknown as MediaStream;
let getUserMediaImpl: (_constraints: MediaStreamConstraints) => Promise<MediaStream> = () => Promise.resolve(stream);
let getUserMediaConstraints: MediaStreamConstraints[] = [];
let audioInputDevices: MediaDeviceInfo[] = [];
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    mediaDevices: {
      getUserMedia: (constraints: MediaStreamConstraints) => {
        getUserMediaConstraints.push(constraints);
        return getUserMediaImpl(constraints);
      },
      enumerateDevices: async () => audioInputDevices,
    },
  },
});

let recorderStopCount = 0;
let recorderStreams: MediaStream[] = [];
let recorderOptions: Array<MediaRecorderOptions | undefined> = [];
class MediaRecorderStub {
  static isTypeSupported = () => true;
  state: RecordingState = "inactive";
  mimeType: string;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(stream: MediaStream, options?: MediaRecorderOptions) {
    recorderStreams.push(stream);
    recorderOptions.push(options);
    this.mimeType = options?.mimeType ?? "audio/webm";
  }

  start() {
    this.state = "recording";
  }

  stop() {
    if (this.state !== "recording") throw new DOMException("Already stopped", "InvalidStateError");
    recorderStopCount++;
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["audio"], { type: this.mimeType }) } as BlobEvent);
    this.onstop?.();
  }
}
Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: MediaRecorderStub });

type VoiceHook = ReturnType<typeof usePromptVoiceInput>;
let voice: VoiceHook;
let root: Root;
let reportedError: string | null = null;
let harnessProjectId: string | null = null;
let transcripts: string[] = [];

function Harness() {
  voice = usePromptVoiceInput({
    projectId: harnessProjectId,
    onTranscript: (text) => transcripts.push(text),
    onError: (message) => (reportedError = message),
  });
  return null;
}

async function mount() {
  const container = window.document.createElement("div") as unknown as HTMLElement;
  window.document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
}

beforeEach(async () => {
  globalThis.localStorage = makeStorage();
  signInAs("user-a", "token-a");
  recorderStopCount = 0;
  recorderStreams = [];
  recorderOptions = [];
  trackStopCount = 0;
  getUserMediaImpl = () => Promise.resolve(stream);
  getUserMediaConstraints = [];
  audioInputDevices = [];
  reportedError = null;
  harnessProjectId = null;
  transcripts = [];
  transcribeImpl = () => new Promise(() => {});
  transcribeAudioMock.mockClear();
  await mount();
});

afterAll(() => {
  Object.assign(globalThis, { window: originalWindow, document: originalDocument });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
  Object.defineProperty(globalThis, "MediaRecorder", { configurable: true, value: originalMediaRecorder });
  globalThis.localStorage = originalLocalStorage;
});

/** This tab's user, and the session token every tab shares (what requests carry). */
function signInAs(userId: string, token: string) {
  localStorage.setItem(STORAGE_KEYS.authToken, token);
  useAuthStore.setState({
    user: { id: userId, email: `${userId}@example.com`, name: userId, role: "user" } as never,
    token,
  });
}

async function recordAndFailOnce() {
  const sent: Array<{ bytes: string; key: string | undefined }> = [];
  let attempt = 0;
  transcribeImpl = async (audio, options) => {
    sent.push({ bytes: await audio.text(), key: options.idempotencyKey });
    attempt += 1;
    if (attempt === 1) throw Object.assign(new Error("API error 524"), { status: 524 });
    return { text: "kept words", model: "whisper-1", durationSeconds: 3 };
  };
  await act(async () => voice.start());
  await act(async () => {
    voice.stop();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return sent;
}

describe("a failed transcription keeps the recording", () => {
  it("keeps the take after a failure and retries the same bytes with the same Idempotency-Key", async () => {
    const sent = await recordAndFailOnce();

    expect(voice.status).toBe("error");
    expect(voice.hasRetainedRecording).toBe(true);
    expect(reportedError).toBe(TRANSCRIPTION_FAILED_KEPT_MESSAGE);
    expect(sent).toHaveLength(1);

    await act(async () => {
      voice.retry();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]?.key).toBeTruthy();
    expect(transcripts).toEqual(["kept words"]);
    act(() => root.unmount());
  });

  it("retries a kept take under the project it was recorded in, not one opened since", async () => {
    harnessProjectId = "project-recorded";
    await act(async () => root.render(<Harness />));
    await recordAndFailOnce();

    harnessProjectId = "project-opened-later";
    await act(async () => root.render(<Harness />));
    await act(async () => {
      voice.retry();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(transcribeAudioMock).toHaveBeenCalledTimes(2);
    expect(transcribeAudioMock.mock.calls[1]?.[1]).toMatchObject({ projectId: "project-recorded" });
    act(() => root.unmount());
  });

  it("clears the kept take once a retry succeeds", async () => {
    await recordAndFailOnce();
    await act(async () => {
      voice.retry();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(voice.status).toBe("idle");
    expect(voice.hasRetainedRecording).toBe(false);
    act(() => voice.retry());
    expect(transcribeAudioMock).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  it("drops the kept take instead of uploading it as another account after a switch in another tab", async () => {
    await recordAndFailOnce();

    // Another tab signs in as B: the shared session changes, this tab still shows A.
    localStorage.setItem(STORAGE_KEYS.authToken, "token-b");
    await act(async () => {
      voice.retry();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(transcribeAudioMock).toHaveBeenCalledTimes(1);
    expect(voice.status).toBe("idle");
    expect(voice.hasRetainedRecording).toBe(false);
    expect(reportedError).toBe(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);

    // This tab catching up to B does not bring A's take back either.
    signInAs("user-b", "token-b");
    act(() => voice.retry());
    expect(transcribeAudioMock).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("does not upload a take when the account changed while it was recording", async () => {
    await act(async () => voice.start());
    expect(voice.status).toBe("recording");

    // Another tab signs in as B mid-take; this tab still shows A.
    localStorage.setItem(STORAGE_KEYS.authToken, "token-b");
    await act(async () => {
      voice.stop();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(transcribeAudioMock).not.toHaveBeenCalled();
    expect(voice.status).toBe("idle");
    expect(voice.hasRetainedRecording).toBe(false);
    expect(reportedError).toBe(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);
    act(() => root.unmount());
  });

  it("does not upload a take started while this tab was out of step with the shared session", async () => {
    // Another tab already switched to B before the take; this tab still shows A.
    localStorage.setItem(STORAGE_KEYS.authToken, "token-b");
    await act(async () => voice.start());
    await act(async () => {
      voice.stop();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(transcribeAudioMock).not.toHaveBeenCalled();
    expect(reportedError).toBe(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);
    act(() => root.unmount());
  });

  it("does not deliver a transcript that arrives after the account changed", async () => {
    let answer: (value: unknown) => void = () => {};
    transcribeImpl = () => new Promise((resolve) => (answer = resolve));
    await act(async () => voice.start());
    await act(async () => {
      voice.stop();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(voice.status).toBe("transcribing");

    localStorage.setItem(STORAGE_KEYS.authToken, "token-b");
    await act(async () => {
      answer({ text: "A's words", model: "whisper-1", durationSeconds: 3 });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(transcripts).toEqual([]);
    expect(voice.status).toBe("idle");
    expect(reportedError).toBe(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);
    act(() => root.unmount());
  });

  it("drops the kept take on discard", async () => {
    await recordAndFailOnce();

    act(() => voice.discard());

    expect(voice.status).toBe("idle");
    expect(voice.hasRetainedRecording).toBe(false);
    act(() => voice.retry());
    expect(transcribeAudioMock).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("drops the kept take when a new recording starts", async () => {
    await recordAndFailOnce();

    await act(async () => voice.start());

    expect(voice.status).toBe("recording");
    expect(voice.hasRetainedRecording).toBe(false);
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("says why when the server refuses the audio for a lasting reason", () => {
    const quota = Object.assign(new Error("Usage limit reached"), { status: 402 });
    expect(describeTranscriptionFailure(quota)).toBe("Usage limit reached. Your audio is kept — try again.");
    expect(describeTranscriptionFailure(Object.assign(new Error("Busy"), { status: 409 }))).toBe(
      TRANSCRIPTION_FAILED_KEPT_MESSAGE,
    );
    expect(describeTranscriptionFailure(new TypeError("Failed to fetch"))).toBe(TRANSCRIPTION_FAILED_KEPT_MESSAGE);
    act(() => root.unmount());
  });
});

describe("usePromptVoiceInput lifecycle", () => {
  it("uses the selected microphone for the next recording", async () => {
    audioInputDevices = [
      { kind: "audioinput", deviceId: "mic-built-in", label: "Built-in Microphone" },
      { kind: "audioinput", deviceId: "mic-usb", label: "USB Microphone" },
    ] as MediaDeviceInfo[];

    await act(async () => voice.refreshAudioInputDevices());
    act(() => voice.selectAudioInputDevice("mic-usb"));
    await act(async () => voice.start());

    expect(voice.audioInputDevices).toEqual([
      { deviceId: "mic-built-in", label: "Built-in Microphone" },
      { deviceId: "mic-usb", label: "USB Microphone" },
    ]);
    expect(getUserMediaConstraints).toEqual([{ audio: { deviceId: { exact: "mic-usb" } } }]);
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("restores the selected microphone after the voice control remounts", async () => {
    audioInputDevices = [{ kind: "audioinput", deviceId: "mic-usb", label: "USB Microphone" }] as MediaDeviceInfo[];
    await act(async () => voice.refreshAudioInputDevices());
    act(() => voice.selectAudioInputDevice("mic-usb"));

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.promptAudioInputDevice)).toBe("mic-usb");
    act(() => root.unmount());
    await mount();
    await act(async () => voice.start());

    expect(voice.selectedAudioInputDeviceId).toBe("mic-usb");
    expect(getUserMediaConstraints).toEqual([{ audio: { deviceId: { exact: "mic-usb" } } }]);
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("clears the remembered microphone when the browser default is selected", async () => {
    audioInputDevices = [{ kind: "audioinput", deviceId: "mic-usb", label: "USB Microphone" }] as MediaDeviceInfo[];
    await act(async () => voice.refreshAudioInputDevices());
    act(() => voice.selectAudioInputDevice("mic-usb"));
    act(() => voice.selectAudioInputDevice(null));

    expect(globalThis.localStorage.getItem(STORAGE_KEYS.promptAudioInputDevice)).toBeNull();
    act(() => root.unmount());
    await mount();
    await act(async () => voice.start());

    expect(voice.selectedAudioInputDeviceId).toBeNull();
    expect(getUserMediaConstraints).toEqual([{ audio: true }]);
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("restores a remembered microphone when it becomes available again", async () => {
    audioInputDevices = [{ kind: "audioinput", deviceId: "mic-usb", label: "USB Microphone" }] as MediaDeviceInfo[];
    await act(async () => voice.refreshAudioInputDevices());
    act(() => voice.selectAudioInputDevice("mic-usb"));

    audioInputDevices = [];
    await act(async () => voice.refreshAudioInputDevices());
    expect(voice.selectedAudioInputDeviceId).toBeNull();
    expect(globalThis.localStorage.getItem(STORAGE_KEYS.promptAudioInputDevice)).toBe("mic-usb");

    audioInputDevices = [{ kind: "audioinput", deviceId: "mic-usb", label: "USB Microphone" }] as MediaDeviceInfo[];
    await act(async () => voice.refreshAudioInputDevices());

    expect(voice.selectedAudioInputDeviceId).toBe("mic-usb");
    act(() => root.unmount());
  });

  it("previews the selected microphone before recording", async () => {
    act(() => voice.selectAudioInputDevice("mic-usb"));

    await act(async () => voice.startAudioInputPreview());

    expect(getUserMediaConstraints).toEqual([{ audio: { deviceId: { exact: "mic-usb" } } }]);
    act(() => voice.stopAudioInputPreview());
    act(() => root.unmount());
  });

  it("resumes the preview audio context so the input level can update", async () => {
    const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
    const originalRequestAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const originalCancelAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    const startOrder: string[] = [];
    const resume = mock(async () => startOrder.push("resume"));
    const analyser = {
      fftSize: 0,
      frequencyBinCount: 32,
      smoothingTimeConstant: 0,
      disconnect: () => undefined,
      getByteTimeDomainData: (samples: Uint8Array) => samples.fill(129),
    } as unknown as AnalyserNode;
    const source = { connect: () => undefined, disconnect: () => undefined } as unknown as MediaStreamAudioSourceNode;
    class AudioContextStub {
      state: AudioContextState = "suspended";
      resume = resume;
      close = async () => undefined;
      createMediaStreamSource = () => source;
      createAnalyser = () => analyser;
    }

    Object.defineProperty(window, "AudioContext", {
      configurable: true,
      value: AudioContextStub,
    });
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => undefined });
    getUserMediaImpl = async () => {
      startOrder.push("get-user-media");
      return stream;
    };

    try {
      await act(async () => voice.startAudioInputPreview());
      expect(resume).toHaveBeenCalledTimes(1);
      expect(startOrder).toEqual(["resume", "get-user-media"]);
      expect(voice.audioInputLevel).toBeGreaterThan(0.22);
    } finally {
      act(() => voice.stopAudioInputPreview());
      act(() => root.unmount());
      if (originalAudioContext) Object.defineProperty(window, "AudioContext", originalAudioContext);
      else delete (window as typeof window & { AudioContext?: typeof AudioContext }).AudioContext;
      if (originalRequestAnimationFrame)
        Object.defineProperty(globalThis, "requestAnimationFrame", originalRequestAnimationFrame);
      else
        delete (globalThis as typeof globalThis & { requestAnimationFrame?: typeof requestAnimationFrame })
          .requestAnimationFrame;
      if (originalCancelAnimationFrame)
        Object.defineProperty(globalThis, "cancelAnimationFrame", originalCancelAnimationFrame);
      else
        delete (globalThis as typeof globalThis & { cancelAnimationFrame?: typeof cancelAnimationFrame })
          .cancelAnimationFrame;
    }
  });

  it("stops a preview stream acquired after the audio context resume fails", async () => {
    const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
    let resolveStream: ((stream: MediaStream) => void) | undefined;
    class AudioContextStub {
      state: AudioContextState = "suspended";
      resume = async () => {
        throw new DOMException("Blocked", "NotAllowedError");
      };
      close = async () => undefined;
    }

    Object.defineProperty(window, "AudioContext", { configurable: true, value: AudioContextStub });
    getUserMediaImpl = () =>
      new Promise((resolve) => {
        resolveStream = resolve;
      });

    try {
      await act(async () => voice.startAudioInputPreview());
      resolveStream?.(stream);
      await act(async () => undefined);

      expect(trackStopCount).toBeGreaterThan(0);
    } finally {
      act(() => voice.stopAudioInputPreview());
      act(() => root.unmount());
      if (originalAudioContext) Object.defineProperty(window, "AudioContext", originalAudioContext);
      else delete (window as typeof window & { AudioContext?: typeof AudioContext }).AudioContext;
    }
  });

  it("stops a recording stream acquired after the audio context resume fails", async () => {
    const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
    let resolveStream: ((stream: MediaStream) => void) | undefined;
    class AudioContextStub {
      state: AudioContextState = "suspended";
      resume = async () => {
        throw new DOMException("Blocked", "NotAllowedError");
      };
      close = async () => undefined;
    }

    Object.defineProperty(window, "AudioContext", { configurable: true, value: AudioContextStub });
    getUserMediaImpl = () =>
      new Promise((resolve) => {
        resolveStream = resolve;
      });

    try {
      await act(async () => voice.start());
      resolveStream?.(stream);
      await act(async () => undefined);

      expect(trackStopCount).toBeGreaterThan(0);
      expect(voice.status).toBe("error");
    } finally {
      act(() => root.unmount());
      if (originalAudioContext) Object.defineProperty(window, "AudioContext", originalAudioContext);
      else delete (window as typeof window & { AudioContext?: typeof AudioContext }).AudioContext;
    }
  });

  it("records through a 110 percent microphone gain node", async () => {
    const originalAudioContext = Object.getOwnPropertyDescriptor(window, "AudioContext");
    const originalRequestAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, "requestAnimationFrame");
    const originalCancelAnimationFrame = Object.getOwnPropertyDescriptor(globalThis, "cancelAnimationFrame");
    const amplifiedStream = { getTracks: () => [] } as unknown as MediaStream;
    const gain = {
      gain: { value: 0 },
      connect: () => undefined,
      disconnect: () => undefined,
    } as unknown as GainNode;
    const destination = { stream: amplifiedStream } as unknown as MediaStreamAudioDestinationNode;
    const source = { connect: () => undefined, disconnect: () => undefined } as unknown as MediaStreamAudioSourceNode;
    const analyser = {
      fftSize: 0,
      smoothingTimeConstant: 0,
      disconnect: () => undefined,
      getByteTimeDomainData: (samples: Uint8Array) => samples.fill(129),
    } as unknown as AnalyserNode;
    class AudioContextStub {
      state: AudioContextState = "running";
      resume = async () => undefined;
      close = async () => undefined;
      createMediaStreamSource = () => source;
      createGain = () => gain;
      createMediaStreamDestination = () => destination;
      createAnalyser = () => analyser;
    }

    Object.defineProperty(window, "AudioContext", { configurable: true, value: AudioContextStub });
    Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: () => 1 });
    Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => undefined });

    try {
      await act(async () => voice.start());

      expect(gain.gain.value).toBe(MICROPHONE_RECORDING_GAIN);
      expect(recorderStreams).toEqual([amplifiedStream]);
      expect(voice.audioInputLevel).toBeGreaterThan(0.22);
      act(() => voice.cancel());
      expect(voice.audioInputLevel).toBe(0);
    } finally {
      act(() => voice.cancel());
      act(() => root.unmount());
      if (originalAudioContext) Object.defineProperty(window, "AudioContext", originalAudioContext);
      else delete (window as typeof window & { AudioContext?: typeof AudioContext }).AudioContext;
      if (originalRequestAnimationFrame)
        Object.defineProperty(globalThis, "requestAnimationFrame", originalRequestAnimationFrame);
      else
        delete (globalThis as typeof globalThis & { requestAnimationFrame?: typeof requestAnimationFrame })
          .requestAnimationFrame;
      if (originalCancelAnimationFrame)
        Object.defineProperty(globalThis, "cancelAnimationFrame", originalCancelAnimationFrame);
      else
        delete (globalThis as typeof globalThis & { cancelAnimationFrame?: typeof cancelAnimationFrame })
          .cancelAnimationFrame;
    }
  });

  it("keeps recording ready when microphone preview fails", async () => {
    getUserMediaImpl = () => Promise.reject(new DOMException("Busy", "NotReadableError"));

    await act(async () => voice.startAudioInputPreview());

    expect(voice.status).toBe("idle");
    expect(voice.audioInputPreviewError).toBe("Busy");
    expect(reportedError).toBeNull();
    act(() => root.unmount());
  });

  it("returns to the browser default when the selected microphone is removed", async () => {
    audioInputDevices = [{ kind: "audioinput", deviceId: "mic-usb", label: "USB Microphone" }] as MediaDeviceInfo[];
    await act(async () => voice.refreshAudioInputDevices());
    act(() => voice.selectAudioInputDevice("mic-usb"));

    audioInputDevices = [];
    await act(async () => voice.refreshAudioInputDevices());
    await act(async () => voice.start());

    expect(voice.selectedAudioInputDeviceId).toBeNull();
    expect(getUserMediaConstraints).toEqual([{ audio: true }]);
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("explains when a selected microphone is no longer available", async () => {
    act(() => voice.selectAudioInputDevice("mic-usb"));
    getUserMediaImpl = () => Promise.reject(new DOMException("Gone", "OverconstrainedError"));

    await act(async () => voice.start());

    expect(voice.status).toBe("error");
    expect(reportedError).toBe(
      "The selected microphone is no longer available. Choose another microphone and try again.",
    );
    act(() => root.unmount());
  });

  it("sends the current project with the recording", async () => {
    harnessProjectId = "11111111-1111-4111-8111-111111111111";
    await act(async () => root.render(<Harness />));
    await act(async () => voice.start());

    act(() => voice.stop());

    expect(transcribeAudioMock.mock.calls[0]?.[1]).toMatchObject({ projectId: harnessProjectId });
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("records compact speech audio in the browser's chosen format", async () => {
    await act(async () => voice.start());

    expect(recorderOptions).toEqual([
      { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: PROMPT_RECORDING_AUDIO_BITS_PER_SECOND },
    ]);
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("keeps recording past two minutes and stops itself at the ten-minute cap", async () => {
    const realSetTimeout = window.setTimeout;
    const scheduled: Array<{ callback: () => void; delayMs: number }> = [];
    window.setTimeout = ((callback: () => void, delayMs = 0) => {
      scheduled.push({ callback, delayMs });
      return scheduled.length;
    }) as typeof window.setTimeout;
    try {
      await act(async () => voice.start());
    } finally {
      window.setTimeout = realSetTimeout;
    }

    const autoStop = scheduled.find(({ delayMs }) => delayMs === MAX_PROMPT_RECORDING_SECONDS * 1000);
    expect(MAX_PROMPT_RECORDING_SECONDS * 1000).toBe(600_000);
    expect(scheduled.some(({ delayMs }) => delayMs > 0 && delayMs < MAX_PROMPT_RECORDING_SECONDS * 1000)).toBe(false);
    expect(voice.status).toBe("recording");

    act(() => autoStop?.callback());

    expect(recorderStopCount).toBe(1);
    expect(transcribeAudioMock).toHaveBeenCalledTimes(1);
    expect(voice.status).toBe("transcribing");
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("guards double-stop and enters transcription once", async () => {
    await act(async () => voice.start());
    expect(voice.status).toBe("recording");

    act(() => {
      voice.stop();
      voice.stop();
    });

    expect(recorderStopCount).toBe(1);
    expect(transcribeAudioMock).toHaveBeenCalledTimes(1);
    expect(voice.status).toBe("transcribing");
    act(() => voice.cancel());
    act(() => root.unmount());
  });

  it("aborts an in-flight transcription when canceled", async () => {
    let requestSignal: AbortSignal | undefined;
    transcribeImpl = (_audio, options) => {
      requestSignal = options.signal;
      return new Promise(() => {});
    };
    await act(async () => voice.start());
    act(() => voice.stop());
    expect(requestSignal?.aborted).toBe(false);

    act(() => voice.cancel());
    expect(requestSignal?.aborted).toBe(true);
    expect(voice.status).toBe("idle");
    act(() => root.unmount());
  });

  it("stops the recorder and media tracks when unmounted", async () => {
    await act(async () => voice.start());
    act(() => root.unmount());
    expect(recorderStopCount).toBe(1);
    expect(trackStopCount).toBeGreaterThan(0);
    expect(transcribeAudioMock).not.toHaveBeenCalled();
  });

  it("surfaces microphone permission denial without starting a recorder", async () => {
    getUserMediaImpl = () => Promise.reject(new DOMException("Denied", "NotAllowedError"));
    await act(async () => voice.start());
    expect(voice.status).toBe("error");
    expect(recorderStopCount).toBe(0);
    act(() => root.unmount());
  });
});
