import { useCallback, useEffect, useRef, useState } from "react";
import { BROWSER_STREAM_CLOSE, type BrowserHostMessage, type BrowserViewerMessage } from "../../lib/browser-contract";
import {
  BrowserStream,
  browserStreamUrl,
  type DecodedFrame,
  decodeJpegFrame,
  FrameDecodeQueue,
  FrameLagMeter,
  isSilentRetryClose,
  streamTelemetry,
} from "./browser-stream";
import { reconnectDelay } from "./browser-view-state";

export type BrowserStreamStatus =
  | { kind: "connecting" }
  | { kind: "open" }
  | { kind: "disconnected"; attempt: number; retryAt: number | null }
  | { kind: "closed" }
  | { kind: "capacity" }
  | { kind: "host_gone" };

interface StreamFrameSink {
  /** Draws a borrowed decoded frame synchronously; the presentation queue closes it afterwards. */
  draw: (frame: DecodedFrame) => void;
}

/**
 * Keeps one tab's stream open while the tab is on screen: decodes frames off
 * the main path and paints them through one bounded, rAF-paced queue,
 * reports lag, reconnects 0.5/1/2/4/8 s after a drop and then waits for the
 * person, and reconnects at once, silently, when the server restarts.
 */
export function useBrowserStream({
  projectId,
  tabId,
  enabled,
  sink,
  onMessage,
}: {
  projectId: string;
  tabId: string;
  enabled: boolean;
  sink: StreamFrameSink;
  onMessage: (message: BrowserHostMessage) => void;
}) {
  const [status, setStatus] = useState<BrowserStreamStatus>({ kind: "connecting" });
  const [hasFrame, setHasFrame] = useState(false);
  const hasFrameRef = useRef(false);
  const [connectSeq, setConnectSeq] = useState(0);
  const streamRef = useRef<BrowserStream | null>(null);
  const attemptRef = useRef(0);
  /** Frame lag is measured per connection and per showing: replays of an old frame are not lag. */
  const lagRef = useRef(new FrameLagMeter());
  const onMessageRef = useRef(onMessage);
  onMessageRef.current = onMessage;
  const sinkRef = useRef(sink);
  sinkRef.current = sink;

  // biome-ignore lint/correctness/useExhaustiveDependencies: connectSeq is the manual reconnect trigger.
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const telemetry = streamTelemetry(tabId);
    const frames = new FrameDecodeQueue(
      decodeJpegFrame,
      (bitmap) => {
        if (disposed) return;
        sinkRef.current.draw(bitmap);
        // Frames go straight to the canvas: only the first one is news to React.
        if (!hasFrameRef.current) {
          hasFrameRef.current = true;
          setHasFrame(true);
        }
      },
      telemetry,
    );

    const connect = () => {
      if (disposed) return;
      // Each connection numbers its frames from the start again.
      frames.reset();
      // A (re)connection starts with the host's last frame, which is old by design: not lag.
      lagRef.current = new FrameLagMeter();
      setStatus((current) => (current.kind === "disconnected" ? current : { kind: "connecting" }));
      const stream = new BrowserStream(browserStreamUrl(projectId, tabId, window.location.href), {
        onOpen: () => {
          attemptRef.current = 0;
          setStatus({ kind: "open" });
        },
        onFrame: (header, jpeg) => {
          const behind = lagRef.current.sample(header.ts, Date.now());
          if (behind !== null) stream.send({ type: "slow", behind_ms: behind });
          telemetry.counts.received++;
          frames.push({ seq: header.seq, jpeg });
        },
        onMessage: (message) => {
          if (message.type === "closed") setStatus({ kind: "closed" });
          onMessageRef.current(message);
        },
        onClose: (code) => {
          streamRef.current = null;
          if (disposed) return;
          if (code === BROWSER_STREAM_CLOSE.tabNotFound) return setStatus({ kind: "closed" });
          if (code === BROWSER_STREAM_CLOSE.capacity) return setStatus({ kind: "capacity" });
          if (code === BROWSER_STREAM_CLOSE.hostGone) return setStatus({ kind: "host_gone" });
          if (isSilentRetryClose(code)) {
            connect();
            return;
          }
          const attempt = attemptRef.current;
          const delay = reconnectDelay(attempt);
          attemptRef.current = attempt + 1;
          setStatus({ kind: "disconnected", attempt, retryAt: delay === null ? null : Date.now() + delay });
          if (delay !== null) retryTimer = setTimeout(connect, delay);
        },
      });
      streamRef.current = stream;
      stream.connect();
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      frames.reset();
      streamRef.current?.close();
      streamRef.current = null;
    };
  }, [enabled, projectId, tabId, connectSeq]);

  const send = useCallback((message: BrowserViewerMessage) => {
    // Shown again, the host first replays the frame the tab missed while hidden: not lag either.
    if (message.type === "visible" && message.value) lagRef.current = new FrameLagMeter();
    streamRef.current?.send(message);
  }, []);

  /** The person's "Reconnect": a fresh round of automatic retries. */
  const reconnect = useCallback(() => {
    attemptRef.current = 0;
    setStatus({ kind: "connecting" });
    setConnectSeq((value) => value + 1);
  }, []);

  return { status, hasFrame, send, reconnect };
}
