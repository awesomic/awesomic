import { useCallback, useEffect, useRef, useState } from "react";
import { transcribeAudio } from "../../api/audio-transcription";
import {
  readPromptAudioInputPreference,
  writePromptAudioInputPreference,
} from "../../lib/prompt-audio-input-preference";
import { STORAGE_KEYS } from "../../lib/storage-keys";
import { useAuthStore } from "../../stores/auth-store";
import { secureUuid } from "../../utils/uuid";
import { MAX_PROMPT_RECORDING_SECONDS, PROMPT_RECORDING_AUDIO_BITS_PER_SECOND } from "./voice-recording-limits";

export type PromptVoiceStatus = "idle" | "requesting_permission" | "recording" | "transcribing" | "error";

const AUDIO_MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4"] as const;
export const MICROPHONE_RECORDING_GAIN = 1.1;
const AUDIO_INPUT_PREVIEW_SENSITIVITY = 32;

/** Shown when a finished recording could not be transcribed; the audio stays for "Try again". */
export const TRANSCRIPTION_FAILED_KEPT_MESSAGE = "Couldn't transcribe your recording. Your audio is kept — try again.";

/** Shown when a kept take is dropped because the account changed since it was recorded. */
export const KEPT_RECORDING_OWNER_CHANGED_MESSAGE =
  "Your recording was discarded because you're now signed in to a different account.";

/**
 * Who a take belongs to: the user and session this tab shows, and the session every tab shares,
 * which is the one a request actually carries (`api/client.ts`). Another tab switching accounts
 * replaces the shared session without changing this tab's user or token, so all three are kept.
 */
export interface RecordingOwner {
  userId: string | null;
  tabToken: string | null;
  sessionToken: string | null;
}

export function readRecordingOwner(): RecordingOwner {
  const { user, token } = useAuthStore.getState();
  return {
    userId: user?.id ?? null,
    tabToken: token,
    sessionToken: localStorage.getItem(STORAGE_KEYS.authToken),
  };
}

/**
 * A take may only be sent by the signed-in user who recorded it, over the session this tab shows:
 * captured when the take starts and checked again before every upload and before the transcript lands.
 */
export function isSameRecordingOwner(recorded: RecordingOwner, current: RecordingOwner): boolean {
  return (
    recorded.userId !== null &&
    recorded.tabToken === recorded.sessionToken &&
    recorded.userId === current.userId &&
    recorded.tabToken === current.tabToken &&
    recorded.sessionToken === current.sessionToken
  );
}

/**
 * A finished take waiting for (another) transcription attempt, with the key every attempt reuses,
 * the project it was recorded in (a retry is billed to that project, never to one opened since)
 * and its owner (a retry never uploads one account's audio as another's).
 */
interface RetainedRecording {
  audio: Blob;
  idempotencyKey: string;
  projectId: string | null;
  owner: RecordingOwner;
}

/**
 * The message for a failed transcription. A timeout, a 5xx/524, a network drop or a 408/409/429
 * gets the plain "kept" message; any other client error (quota, unsupported audio) keeps its own
 * reason in front, because "try again" alone would hide why it failed.
 */
export function describeTranscriptionFailure(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  const transient = typeof status !== "number" || status >= 500 || status === 408 || status === 409 || status === 429;
  if (transient || !(error instanceof Error) || !error.message.trim()) return TRANSCRIPTION_FAILED_KEPT_MESSAGE;
  const reason = error.message.trim().replace(/[.!?]?$/, ".");
  return `${reason} Your audio is kept — try again.`;
}

export interface PromptAudioInputDevice {
  deviceId: string;
  label: string;
}

interface UsePromptVoiceInputOptions {
  /** The project the composer writes into; scopes transcription usage to its team. */
  projectId?: string | null;
  onTranscript: (text: string) => void;
  onError?: (message: string) => void;
}

function getAudioInputLevel(samples: Uint8Array): number {
  const sum = samples.reduce((total, sample) => total + Math.abs(sample - 128), 0);
  return Math.min(1, (sum / samples.length / 128) * AUDIO_INPUT_PREVIEW_SENSITIVITY);
}

function describeRecordingError(error: unknown): string {
  if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
    return "Microphone access was denied. Allow it in your browser settings and try again.";
  }
  if (error instanceof DOMException && error.name === "NotFoundError") {
    return "No microphone was found.";
  }
  if (
    error instanceof DOMException &&
    (error.name === "OverconstrainedError" || error.name === "ConstraintNotSatisfiedError")
  ) {
    return "The selected microphone is no longer available. Choose another microphone and try again.";
  }
  return error instanceof Error ? error.message : "Voice recording failed. Please try again.";
}

export function usePromptVoiceInput({ projectId = null, onTranscript, onError }: UsePromptVoiceInputOptions) {
  const [initialAudioInputDeviceId] = useState(readPromptAudioInputPreference);
  const [status, setStatus] = useState<PromptVoiceStatus>("idle");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [audioInputDevices, setAudioInputDevices] = useState<PromptAudioInputDevice[]>([]);
  const [selectedAudioInputDeviceId, setSelectedAudioInputDeviceId] = useState<string | null>(null);
  const [audioInputLevel, setAudioInputLevel] = useState(0);
  // Exposed so the in-field recording equalizer can read the live frequency
  // spectrum. Additive to the shipped level-meter pipeline — set on record
  // start, cleared on cleanup.
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [audioInputPreviewError, setAudioInputPreviewError] = useState<string | null>(null);
  // True while a take whose transcription failed is kept for "Try again" / "Discard".
  const [hasRetainedRecording, setHasRetainedRecording] = useState(false);
  const retainedRecordingRef = useRef<RetainedRecording | null>(null);
  const preferredAudioInputDeviceIdRef = useRef(initialAudioInputDeviceId);
  const mountedRef = useRef(true);
  const operationRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animationFrameRef = useRef<number | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const discardRecordingRef = useRef(false);
  const stopRequestedRef = useRef(false);
  const elapsedIntervalRef = useRef<number | null>(null);
  const maxDurationTimerRef = useRef<number | null>(null);
  const audioInputPreviewStreamRef = useRef<MediaStream | null>(null);
  const audioInputPreviewContextRef = useRef<AudioContext | null>(null);
  const audioInputPreviewSourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const audioInputPreviewAnalyserRef = useRef<AnalyserNode | null>(null);
  const audioInputPreviewFrameRef = useRef<number | null>(null);
  const audioInputPreviewOperationRef = useRef(0);

  const cleanupCapture = useCallback(() => {
    if (elapsedIntervalRef.current !== null) window.clearInterval(elapsedIntervalRef.current);
    if (maxDurationTimerRef.current !== null) window.clearTimeout(maxDurationTimerRef.current);
    elapsedIntervalRef.current = null;
    maxDurationTimerRef.current = null;
    if (animationFrameRef.current !== null) cancelAnimationFrame(animationFrameRef.current);
    animationFrameRef.current = null;
    sourceRef.current?.disconnect();
    analyserRef.current?.disconnect();
    sourceRef.current = null;
    analyserRef.current = null;
    const audioContext = audioContextRef.current;
    audioContextRef.current = null;
    if (audioContext && audioContext.state !== "closed") void audioContext.close();
    streamRef.current?.getTracks().forEach((track) => {
      track.stop();
    });
    streamRef.current = null;
    recorderRef.current = null;
    if (mountedRef.current) {
      setAudioInputLevel(0);
      setAnalyser(null);
    }
  }, []);

  const monitorAudioInputLevel = useCallback((analyser: AnalyserNode) => {
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reducedMotion) return;
    const samples = new Uint8Array(analyser.fftSize);
    const draw = () => {
      if (!mountedRef.current || analyserRef.current !== analyser) return;
      analyser.getByteTimeDomainData(samples);
      setAudioInputLevel(getAudioInputLevel(samples));
      animationFrameRef.current = requestAnimationFrame(draw);
    };
    draw();
  }, []);

  const fail = useCallback(
    (error: unknown) => {
      if (!mountedRef.current) return;
      const message = describeRecordingError(error);
      setStatus("error");
      onError?.(message);
    },
    [onError],
  );

  const clearRetainedRecording = useCallback(() => {
    retainedRecordingRef.current = null;
    if (mountedRef.current) setHasRetainedRecording(false);
  }, []);

  /**
   * Sends a finished take. The take stays in `retainedRecordingRef` until the transcript arrives,
   * so any failure — timeout, 5xx, the edge's 524, a dropped connection — leaves it for a retry.
   * Every attempt reuses the take's Idempotency-Key: if an earlier attempt finished on the server
   * after the browser gave up, the route replays that stored transcript instead of paying for it again.
   */
  const sendRecording = useCallback(
    (recording: RetainedRecording, operation: number) => {
      retainedRecordingRef.current = recording;
      const abortController = new AbortController();
      abortRef.current = abortController;
      setHasRetainedRecording(false);
      setStatus("transcribing");
      void transcribeAudio(recording.audio, {
        signal: abortController.signal,
        idempotencyKey: recording.idempotencyKey,
        projectId: recording.projectId,
      })
        .then((result) => {
          if (!mountedRef.current || operation !== operationRef.current) return;
          retainedRecordingRef.current = null;
          // The account changed while this take was being transcribed: its words are not for this user.
          if (!isSameRecordingOwner(recording.owner, readRecordingOwner())) {
            setHasRetainedRecording(false);
            setStatus("idle");
            onError?.(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);
            return;
          }
          onTranscript(result.text);
          setStatus("idle");
        })
        .catch((error) => {
          if (abortController.signal.aborted || operation !== operationRef.current || !mountedRef.current) return;
          setHasRetainedRecording(true);
          setStatus("error");
          onError?.(describeTranscriptionFailure(error));
        })
        .finally(() => {
          if (abortRef.current === abortController) abortRef.current = null;
        });
    },
    [onError, onTranscript],
  );

  const refreshAudioInputDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!mountedRef.current) return;
      const inputs = devices
        .filter((device) => device.kind === "audioinput")
        .map((device, index) => ({
          deviceId: device.deviceId,
          label: device.label || `Microphone ${index + 1}`,
        }));
      setAudioInputDevices(inputs);
      const preferredDeviceId = preferredAudioInputDeviceIdRef.current;
      setSelectedAudioInputDeviceId(
        preferredDeviceId && inputs.some((device) => device.deviceId === preferredDeviceId) ? preferredDeviceId : null,
      );
    } catch {
      // Device discovery is optional. Capture still uses the browser default input.
    }
  }, []);

  const clearAudioInputPreview = useCallback(() => {
    if (audioInputPreviewFrameRef.current !== null) cancelAnimationFrame(audioInputPreviewFrameRef.current);
    audioInputPreviewFrameRef.current = null;
    audioInputPreviewSourceRef.current?.disconnect();
    audioInputPreviewAnalyserRef.current?.disconnect();
    audioInputPreviewSourceRef.current = null;
    audioInputPreviewAnalyserRef.current = null;
    const audioContext = audioInputPreviewContextRef.current;
    audioInputPreviewContextRef.current = null;
    if (audioContext && audioContext.state !== "closed") void audioContext.close();
    audioInputPreviewStreamRef.current?.getTracks().forEach((track) => {
      track.stop();
    });
    audioInputPreviewStreamRef.current = null;
  }, []);

  const stopAudioInputPreview = useCallback(() => {
    audioInputPreviewOperationRef.current += 1;
    clearAudioInputPreview();
    if (mountedRef.current) setAudioInputLevel(0);
  }, [clearAudioInputPreview]);

  const startAudioInputPreview = useCallback(
    async (deviceId = selectedAudioInputDeviceId) => {
      if (!navigator.mediaDevices?.getUserMedia) return;
      stopAudioInputPreview();
      setAudioInputPreviewError(null);
      const operation = ++audioInputPreviewOperationRef.current;
      let previewStreamPromise: Promise<MediaStream> | null = null;
      let previewStreamCaptured = false;
      try {
        const AudioContextCtor =
          window.AudioContext ??
          (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        const audioContext = AudioContextCtor ? new AudioContextCtor() : null;
        if (audioContext) audioInputPreviewContextRef.current = audioContext;
        const resumePreviewContext = audioContext ? audioContext.resume() : Promise.resolve();
        previewStreamPromise = navigator.mediaDevices.getUserMedia({
          audio: deviceId ? { deviceId: { exact: deviceId } } : true,
        });
        const [, stream] = await Promise.all([resumePreviewContext, previewStreamPromise]);
        if (!mountedRef.current || operation !== audioInputPreviewOperationRef.current) {
          stream.getTracks().forEach((track) => {
            track.stop();
          });
          return;
        }
        audioInputPreviewStreamRef.current = stream;
        previewStreamCaptured = true;
        void refreshAudioInputDevices();
        if (!audioContext) {
          clearAudioInputPreview();
          return;
        }
        const source = audioContext.createMediaStreamSource(stream);
        const analyser = audioContext.createAnalyser();
        analyser.fftSize = 64;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);
        audioInputPreviewSourceRef.current = source;
        audioInputPreviewAnalyserRef.current = analyser;
        const samples = new Uint8Array(analyser.fftSize);
        const draw = () => {
          if (!mountedRef.current || audioInputPreviewAnalyserRef.current !== analyser) return;
          analyser.getByteTimeDomainData(samples);
          setAudioInputLevel(getAudioInputLevel(samples));
          audioInputPreviewFrameRef.current = requestAnimationFrame(draw);
        };
        draw();
      } catch (error) {
        if (!previewStreamCaptured && previewStreamPromise) {
          void previewStreamPromise.then(
            (stream) => {
              stream.getTracks().forEach((track) => {
                track.stop();
              });
            },
            () => {
              // No stream needs cleanup when device access itself fails.
            },
          );
        }
        if (mountedRef.current && operation === audioInputPreviewOperationRef.current) {
          clearAudioInputPreview();
          setAudioInputPreviewError(describeRecordingError(error));
        }
      }
    },
    [clearAudioInputPreview, refreshAudioInputDevices, selectedAudioInputDeviceId, stopAudioInputPreview],
  );

  const start = useCallback(async () => {
    if (status !== "idle" && status !== "error") return;
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      fail(new Error("Voice input is not supported by this browser."));
      return;
    }

    const operation = ++operationRef.current;
    // The take belongs to whoever is signed in when it starts, not when it stops.
    const owner = readRecordingOwner();
    // A new take replaces a kept one that failed to transcribe.
    clearRetainedRecording();
    stopAudioInputPreview();
    discardRecordingRef.current = false;
    stopRequestedRef.current = false;
    setElapsedSeconds(0);
    setStatus("requesting_permission");
    let microphoneStreamPromise: Promise<MediaStream> | null = null;
    let microphoneStreamCaptured = false;
    let audioContext: AudioContext | null = null;
    try {
      const AudioContextCtor =
        window.AudioContext ??
        (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      audioContext = AudioContextCtor ? new AudioContextCtor() : null;
      if (audioContext) audioContextRef.current = audioContext;
      const resumeAudioContext = audioContext ? audioContext.resume() : Promise.resolve();
      microphoneStreamPromise = navigator.mediaDevices.getUserMedia({
        audio: selectedAudioInputDeviceId ? { deviceId: { exact: selectedAudioInputDeviceId } } : true,
      });
      const [, stream] = await Promise.all([resumeAudioContext, microphoneStreamPromise]);
      if (!mountedRef.current || operation !== operationRef.current) {
        stream.getTracks().forEach((track) => {
          track.stop();
        });
        return;
      }
      streamRef.current = stream;
      microphoneStreamCaptured = true;
      void refreshAudioInputDevices();

      let recordingStream = stream;
      if (audioContext) {
        const source = audioContext.createMediaStreamSource(stream);
        const gain = audioContext.createGain();
        const destination = audioContext.createMediaStreamDestination();
        const analyser = audioContext.createAnalyser();
        gain.gain.value = MICROPHONE_RECORDING_GAIN;
        // 1024 gives the recording equalizer a rich spectrum; the level meter
        // reads time-domain RMS off the same node, unaffected by fftSize.
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(gain);
        gain.connect(destination);
        gain.connect(analyser);
        recordingStream = destination.stream;
        sourceRef.current = source;
        analyserRef.current = analyser;
        setAnalyser(analyser);
        monitorAudioInputLevel(analyser);
      }

      const supportedMime = AUDIO_MIME_TYPES.find((mime) => MediaRecorder.isTypeSupported?.(mime));
      const recorder = new MediaRecorder(recordingStream, {
        ...(supportedMime ? { mimeType: supportedMime } : {}),
        audioBitsPerSecond: PROMPT_RECORDING_AUDIO_BITS_PER_SECOND,
      });
      recorderRef.current = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = (event) => {
        discardRecordingRef.current = true;
        if (recorder.state === "recording" && !stopRequestedRef.current) {
          stopRequestedRef.current = true;
          recorder.stop();
        } else {
          cleanupCapture();
        }
        fail((event as Event & { error?: DOMException }).error ?? new Error("Recording failed."));
      };
      recorder.onstop = () => {
        cleanupCapture();
        if (discardRecordingRef.current || operation !== operationRef.current || !mountedRef.current) return;
        // The account changed while recording (here or in another tab): never upload this audio as someone else.
        if (!isSameRecordingOwner(owner, readRecordingOwner())) {
          setStatus("idle");
          onError?.(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);
          return;
        }
        const audio = new Blob(chunks, { type: recorder.mimeType || supportedMime || "audio/webm" });
        sendRecording({ audio, idempotencyKey: secureUuid(), projectId, owner }, operation);
      };

      recorder.start(200);
      setStatus("recording");
      const startedAt = Date.now();
      elapsedIntervalRef.current = window.setInterval(() => {
        setElapsedSeconds(Math.min(MAX_PROMPT_RECORDING_SECONDS, Math.floor((Date.now() - startedAt) / 1000)));
      }, 250);
      maxDurationTimerRef.current = window.setTimeout(() => {
        if (recorderRef.current?.state !== "recording" || stopRequestedRef.current) return;
        stopRequestedRef.current = true;
        recorderRef.current.stop();
      }, MAX_PROMPT_RECORDING_SECONDS * 1000);
    } catch (error) {
      if (!microphoneStreamCaptured && microphoneStreamPromise) {
        void microphoneStreamPromise.then(
          (stream) => {
            stream.getTracks().forEach((track) => {
              track.stop();
            });
          },
          () => {
            // No stream needs cleanup when microphone access itself fails.
          },
        );
      }
      if (operation === operationRef.current) cleanupCapture();
      else if (audioContextRef.current === audioContext) {
        audioContextRef.current = null;
        if (audioContext && audioContext.state !== "closed") void audioContext.close();
      }
      if (operation === operationRef.current) fail(error);
    }
  }, [
    cleanupCapture,
    clearRetainedRecording,
    fail,
    onError,
    refreshAudioInputDevices,
    monitorAudioInputLevel,
    projectId,
    selectedAudioInputDeviceId,
    sendRecording,
    status,
    stopAudioInputPreview,
  ]);

  const stop = useCallback(() => {
    const recorder = recorderRef.current;
    if (recorder?.state === "recording" && !stopRequestedRef.current) {
      stopRequestedRef.current = true;
      recorder.stop();
    }
  }, []);

  /**
   * Sends the kept take again, with its original Idempotency-Key — only for the account that
   * recorded it. After an account switch (here or in another tab) the take is dropped instead.
   */
  const retry = useCallback(() => {
    const recording = retainedRecordingRef.current;
    if (!recording || status !== "error") return;
    if (!isSameRecordingOwner(recording.owner, readRecordingOwner())) {
      clearRetainedRecording();
      setStatus("idle");
      onError?.(KEPT_RECORDING_OWNER_CHANGED_MESSAGE);
      return;
    }
    sendRecording(recording, operationRef.current);
  }, [clearRetainedRecording, onError, sendRecording, status]);

  /** Cancels a take or its transcription, and drops a kept take ("Discard"). */
  const cancel = useCallback(() => {
    operationRef.current += 1;
    discardRecordingRef.current = true;
    clearRetainedRecording();
    abortRef.current?.abort();
    abortRef.current = null;
    const recorder = recorderRef.current;
    if (recorder?.state === "recording" && !stopRequestedRef.current) {
      stopRequestedRef.current = true;
      recorder.stop();
    } else cleanupCapture();
    if (mountedRef.current) setStatus("idle");
  }, [cleanupCapture, clearRetainedRecording]);

  const selectAudioInputDevice = useCallback((deviceId: string | null) => {
    preferredAudioInputDeviceIdRef.current = deviceId;
    setSelectedAudioInputDeviceId(deviceId);
    writePromptAudioInputPreference(deviceId);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshAudioInputDevices();
    const mediaDevices = navigator.mediaDevices;
    mediaDevices?.addEventListener?.("devicechange", refreshAudioInputDevices);
    return () => {
      mountedRef.current = false;
      stopAudioInputPreview();
      mediaDevices?.removeEventListener?.("devicechange", refreshAudioInputDevices);
      operationRef.current += 1;
      discardRecordingRef.current = true;
      retainedRecordingRef.current = null;
      abortRef.current?.abort();
      const recorder = recorderRef.current;
      if (recorder?.state === "recording" && !stopRequestedRef.current) {
        stopRequestedRef.current = true;
        recorder.stop();
      }
      cleanupCapture();
    };
  }, [cleanupCapture, refreshAudioInputDevices, stopAudioInputPreview]);

  return {
    status,
    elapsedSeconds,
    audioInputDevices,
    selectedAudioInputDeviceId,
    audioInputLevel,
    analyser,
    audioInputPreviewError,
    hasRetainedRecording,
    selectAudioInputDevice,
    refreshAudioInputDevices,
    startAudioInputPreview,
    stopAudioInputPreview,
    start,
    stop,
    cancel,
    retry,
    discard: cancel,
  };
}
