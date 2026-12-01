import {
  type CSSProperties,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { BROWSER_FILE_CHOOSER_MAX_BYTES, type BrowserViewerMessage } from "../../lib/browser-contract";
import { cn } from "../ui/cn";
import { BrowserFileChooserDialog, BrowserPageDialog, type PageDialog } from "./BrowserPageDialogs";
import {
  clickMessages,
  INPUT_SENTINEL,
  keyAction,
  mapPoint,
  modifierBits,
  mouseButton,
  stickyTextMessages,
  TouchGesture,
  textInputMessages,
  type ViewportSize,
  wheelPixels,
} from "./browser-input";
import { ADDRESS_KEYSHORTCUTS, BROWSER_COPY } from "./browser-view-state";

export interface BrowserViewportHandle {
  /** Puts keyboard focus on the page. */
  focus: () => void;
  /** Takes keyboard focus off the page, which closes a phone's keyboard. */
  blur: () => void;
  showDialog: (dialog: PageDialog) => void;
  showFileChooser: (multiple: boolean) => void;
}

/** Viewport messages wait this long after the last resize, so a drag sends one, not hundreds. */
const RESIZE_SETTLE_MS = 120;
/** Device pixels per CSS pixel the host renders at, at most. */
const MAX_DPR = 2;

/** Every visible size gets an even number of CSS pixels; the host's encoder prefers it. */
function viewportOf(element: HTMLElement): ViewportSize {
  const rect = element.getBoundingClientRect();
  return { width: Math.max(2, Math.floor(rect.width / 2) * 2), height: Math.max(2, Math.floor(rect.height / 2) * 2) };
}

function base64Of(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/**
 * The live page: a canvas showing the newest frame, and the input surface that
 * forwards the person's mouse, wheel, touch and keyboard to it. Keyboard input
 * goes through a hidden text field so IME composition and phone keyboards work;
 * Awesomic's own shortcuts bubble past it to the shell.
 */
export function BrowserViewport({
  canvasRef,
  send,
  connected,
  dimmed,
  phone,
  sticky,
  onStickyUsed,
  onUserInput,
  onKeyboardClose,
  handleRef,
}: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  send: (message: BrowserViewerMessage) => void;
  /** The stream is open; input and viewport messages can go. */
  connected: boolean;
  /** The last frame stays, dimmed, while the stream is away. */
  dimmed: boolean;
  phone: boolean;
  sticky: { shift: boolean; ctrl: boolean };
  onStickyUsed: () => void;
  onUserInput: () => void;
  /** The page lost the keyboard (the hidden text field blurred). */
  onKeyboardClose: () => void;
  handleRef: RefObject<BrowserViewportHandle | null>;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hintId = useId();
  const textRef = useRef<HTMLTextAreaElement | null>(null);
  const [viewport, setViewport] = useState<ViewportSize | null>(null);
  const viewportRef = useRef<ViewportSize | null>(null);
  viewportRef.current = viewport;
  const [dialog, setDialog] = useState<PageDialog | null>(null);
  const [fileChooser, setFileChooser] = useState<{ multiple: boolean } | null>(null);
  const composingRef = useRef(false);
  const sendRef = useRef(send);
  sendRef.current = send;
  const stickyRef = useRef(sticky);
  stickyRef.current = sticky;

  const focusPage = useCallback(() => textRef.current?.focus({ preventScroll: true }), []);
  useImperativeHandle(
    handleRef,
    () => ({
      focus: focusPage,
      blur: () => textRef.current?.blur(),
      showDialog: setDialog,
      showFileChooser: (multiple) => setFileChooser({ multiple }),
    }),
    [focusPage],
  );

  // Size: the remote page is exactly as big as this box.
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const measure = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setViewport(viewportOf(element)), RESIZE_SETTLE_MS);
    };
    setViewport(viewportOf(element));
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!connected || !viewport) return;
    send({
      type: "viewport",
      width: viewport.width,
      height: viewport.height,
      dpr: Math.min(window.devicePixelRatio || 1, MAX_DPR),
      kind: phone ? "phone" : "desktop",
    });
  }, [connected, viewport, phone, send]);

  // Frames flow only while the page can actually be seen.
  useEffect(() => {
    const element = containerRef.current;
    if (!element || !connected) return;
    let intersecting = true;
    let lastSent: boolean | null = null;
    const report = () => {
      const visible = intersecting && document.visibilityState === "visible";
      if (visible === lastSent) return;
      lastSent = visible;
      sendRef.current({ type: "visible", value: visible });
    };
    const observer = new IntersectionObserver((entries) => {
      intersecting = entries.some((entry) => entry.isIntersecting);
      report();
    });
    observer.observe(element);
    document.addEventListener("visibilitychange", report);
    report();
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", report);
    };
  }, [connected]);

  const forward = useCallback(
    (messages: BrowserViewerMessage[]) => {
      if (!connected || messages.length === 0) return;
      for (const message of messages) sendRef.current(message);
      onUserInput();
    },
    [connected, onUserInput],
  );

  const point = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      const size = viewportRef.current;
      if (!canvas || !size) return null;
      return mapPoint(clientX, clientY, canvas.getBoundingClientRect(), size);
    },
    [canvasRef],
  );

  // Wheel and pointer moves are coalesced to one message per animation frame.
  const pendingWheel = useRef<{ x: number; y: number; dx: number; dy: number; modifiers: number } | null>(null);
  const pendingMove = useRef<BrowserViewerMessage | null>(null);
  const frameRef = useRef<number | null>(null);
  const flush = useCallback(() => {
    frameRef.current = null;
    const out: BrowserViewerMessage[] = [];
    if (pendingMove.current) out.push(pendingMove.current);
    if (pendingWheel.current) out.push({ type: "wheel", ...pendingWheel.current });
    pendingMove.current = null;
    pendingWheel.current = null;
    forward(out);
  }, [forward]);
  const scheduleFlush = useCallback(() => {
    if (frameRef.current === null) frameRef.current = requestAnimationFrame(flush);
  }, [flush]);
  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  // Wheel needs a non-passive listener to keep the app from scrolling instead.
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const at = point(event.clientX, event.clientY);
      if (!at) return;
      const { dx, dy } = wheelPixels(event, viewportRef.current?.height ?? 800);
      const current = pendingWheel.current;
      pendingWheel.current = {
        x: at.x,
        y: at.y,
        dx: (current?.dx ?? 0) + dx,
        dy: (current?.dy ?? 0) + dy,
        modifiers: modifierBits(event),
      };
      scheduleFlush();
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [point, scheduleFlush]);

  // Touch: tap, scroll and long press are read here, never by the browser.
  const gesture = useRef(new TouchGesture());
  const pressTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const stopPressTimer = () => {
    if (pressTimer.current) clearInterval(pressTimer.current);
    pressTimer.current = null;
  };
  const touchOutput = (output: ReturnType<TouchGesture["end"]>) => {
    if (!output) return;
    if (output.kind === "click") forward(clickMessages(output.x, output.y, output.button));
    else forward([{ type: "wheel", x: output.x, y: output.y, dx: output.dx, dy: output.dy, modifiers: 0 }]);
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    const at = point(event.clientX, event.clientY);
    if (!at) return;
    if (event.pointerType === "touch") {
      if (!event.isPrimary) {
        gesture.current.cancel();
        stopPressTimer();
        return;
      }
      gesture.current.begin(at.x, at.y, event.timeStamp);
      stopPressTimer();
      pressTimer.current = setInterval(() => {
        const output = gesture.current.poll(performance.now());
        if (output) {
          stopPressTimer();
          touchOutput(output);
        }
      }, 50);
      return;
    }
    // A press on the page gives it the keyboard; phones open theirs only from the key row.
    event.preventDefault();
    focusPage();
    event.currentTarget.setPointerCapture(event.pointerId);
    forward([
      {
        type: "mouse",
        event: "down",
        x: at.x,
        y: at.y,
        button: mouseButton(event.button),
        clicks: Math.max(1, event.detail),
        modifiers: modifierBits(event),
      },
    ]);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const at = point(event.clientX, event.clientY);
    if (!at) return;
    if (event.pointerType === "touch") {
      if (event.isPrimary) touchOutput(gesture.current.move(at.x, at.y, event.timeStamp));
      return;
    }
    pendingMove.current = {
      type: "mouse",
      event: "move",
      x: at.x,
      y: at.y,
      button: event.buttons & 1 ? "left" : event.buttons & 2 ? "right" : "none",
      clicks: 0,
      modifiers: modifierBits(event),
    };
    scheduleFlush();
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const at = point(event.clientX, event.clientY);
    if (event.pointerType === "touch") {
      stopPressTimer();
      if (event.isPrimary && at) touchOutput(gesture.current.end(at.x, at.y, event.timeStamp));
      return;
    }
    if (!at) return;
    flush();
    forward([
      {
        type: "mouse",
        event: "up",
        x: at.x,
        y: at.y,
        button: mouseButton(event.button),
        clicks: Math.max(1, event.detail),
        modifiers: modifierBits(event),
      },
    ]);
  };

  const resetText = () => {
    const field = textRef.current;
    if (!field) return;
    field.value = INPUT_SENTINEL;
    field.setSelectionRange(INPUT_SENTINEL.length, INPUT_SENTINEL.length);
  };

  const onKey = (event: React.KeyboardEvent<HTMLTextAreaElement>, phase: "down" | "up") => {
    const action = keyAction(event.nativeEvent, phase);
    if (action.kind !== "send") return;
    event.preventDefault();
    event.stopPropagation();
    forward([action.message]);
  };

  const onInput = (event: React.FormEvent<HTMLTextAreaElement>) => {
    const native = event.nativeEvent as InputEvent;
    if (composingRef.current || native.isComposing) return;
    const field = event.currentTarget;
    const messages = textInputMessages(native.inputType ?? "", native.data ?? null, field.value);
    const textMessage = messages.length === 1 && messages[0]?.type === "text" ? messages[0] : null;
    const current = stickyRef.current;
    if (textMessage && (current.shift || current.ctrl)) {
      forward(stickyTextMessages(textMessage.text, current));
      onStickyUsed();
    } else {
      forward(messages);
    }
    resetText();
  };

  const canvasStyle: CSSProperties | undefined = viewport
    ? { width: `${viewport.width}px`, height: `${viewport.height}px` }
    : undefined;

  return (
    <>
      <div
        ref={containerRef}
        data-browser-viewport
        // The remote page is one interactive surface; its own controls live inside the frames.
        role="application"
        aria-label="Web page"
        aria-describedby={hintId}
        aria-keyshortcuts={ADDRESS_KEYSHORTCUTS}
        className="relative min-h-0 flex-1 touch-none overflow-hidden bg-background select-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          stopPressTimer();
          gesture.current.cancel();
        }}
        onContextMenu={(event) => event.preventDefault()}
      >
        <canvas
          ref={canvasRef}
          style={canvasStyle}
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-0 left-0 transition-[opacity,filter] duration-300",
            dimmed && "opacity-40 grayscale",
          )}
        />
        {/* Every key goes to the page, so say how to get out. */}
        <span id={hintId} className="sr-only">
          {BROWSER_COPY.keysGoToPage}
        </span>
        {/* The page's keyboard: invisible, and never a control of its own. */}
        <textarea
          ref={textRef}
          aria-label="Type on the page"
          aria-describedby={hintId}
          aria-keyshortcuts={ADDRESS_KEYSHORTCUTS}
          defaultValue={INPUT_SENTINEL}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          style={HIDDEN_FIELD_STYLE}
          onKeyDown={(event) => onKey(event, "down")}
          onKeyUp={(event) => onKey(event, "up")}
          onInput={onInput}
          onBlur={onKeyboardClose}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionUpdate={(event) =>
            forward([
              { type: "ime", text: event.data, selection_start: event.data.length, selection_end: event.data.length },
            ])
          }
          onCompositionEnd={(event) => {
            composingRef.current = false;
            if (event.data) forward([{ type: "text", text: event.data }]);
            resetText();
          }}
          onPaste={(event) => {
            const text = event.clipboardData.getData("text/plain");
            event.preventDefault();
            if (text) forward([{ type: "text", text }]);
          }}
        />
      </div>
      {/* Outside the page's surface: its pointer capture and context-menu guard would eat
          the dialogs' clicks, since React events bubble through portals to their owner. */}
      {dialog && (
        <BrowserPageDialog
          dialog={dialog}
          onAnswer={(accept, promptText) => {
            send({ type: "dialog_answer", accept, ...(promptText !== undefined ? { prompt_text: promptText } : {}) });
            setDialog(null);
            focusPage();
          }}
        />
      )}
      {fileChooser && (
        <BrowserFileChooserDialog
          multiple={fileChooser.multiple}
          maxBytes={BROWSER_FILE_CHOOSER_MAX_BYTES}
          onAnswer={async (files) => {
            setFileChooser(null);
            const encoded = await Promise.all(
              files.map(async (file) => ({
                name: file.name,
                mime: file.type || "application/octet-stream",
                data_base64: base64Of(await file.arrayBuffer()),
              })),
            );
            send({ type: "file_chooser_answer", files: encoded });
          }}
        />
      )}
    </>
  );
}

/** Off screen but focusable: iOS only opens its keyboard for a field that can be laid out. */
const HIDDEN_FIELD_STYLE: CSSProperties = {
  position: "absolute",
  left: 0,
  bottom: 0,
  width: 1,
  height: 1,
  opacity: 0,
  border: 0,
  padding: 0,
  resize: "none",
  pointerEvents: "none",
  fontSize: 16,
};
