import { TAB_WORKSPACE_ATTR } from "../components/tabs/pane-attrs";
import { type ClientSpanAttributes, isClientSentryInitialized, recordClientSpan } from "./sentry";

/** Wire-visible: the Sentry `span.op` of the once-a-minute tab health sample. */
export const TAB_HEALTH_OP = "tab.health";
export const TAB_HEALTH_INTERVAL_MS = 60_000;

const BYTES_PER_MB = 1024 * 1024;

interface TabHealthReading {
  /** `performance.memory.usedJSHeapSize`; Chromium only, so the desktop app and Chrome. */
  jsHeapUsedBytes: number | null;
  domNodes: number;
  mountedTabs: number;
  iframes: number;
  /** Long-task time in the window, or null where the browser has no long-task timing (Safari, iOS). */
  longTaskMs: number | null;
  windowMs: number;
  hidden: boolean;
}

/** The span attributes of one sample: absent readings stay absent instead of reading as zero. */
export function tabHealthAttributes(reading: TabHealthReading): ClientSpanAttributes {
  const attributes: ClientSpanAttributes = {
    dom_nodes: reading.domNodes,
    mounted_tabs: reading.mountedTabs,
    iframes: reading.iframes,
    window_ms: Math.round(reading.windowMs),
    hidden: reading.hidden,
  };
  if (reading.jsHeapUsedBytes !== null) attributes.js_heap_mb = Math.round(reading.jsHeapUsedBytes / BYTES_PER_MB);
  if (reading.longTaskMs !== null) attributes.long_task_ms = Math.round(reading.longTaskMs);
  return attributes;
}

function jsHeapUsedBytes(): number | null {
  const memory = (performance as { memory?: { usedJSHeapSize?: unknown } }).memory;
  return typeof memory?.usedJSHeapSize === "number" ? memory.usedJSHeapSize : null;
}

/**
 * Samples what a tab holds once a minute while it is on screen, and once more as
 * it goes to the background. Each read is a few counters, never a DOM walk in JS.
 * Returns the uninstaller; does nothing while Sentry is off.
 */
export function installTabHealthSampler(): () => void {
  if (!isClientSentryInitialized() || typeof document === "undefined") return () => undefined;

  const longTasksSupported =
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes?.includes("longtask") === true;
  let longTaskMs = 0;
  let windowStart = performance.now();
  const observer = longTasksSupported
    ? new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longTaskMs += entry.duration;
      })
    : null;
  observer?.observe({ type: "longtask", buffered: false });

  const startWindow = () => {
    longTaskMs = 0;
    windowStart = performance.now();
  };
  const sample = (hidden: boolean) => {
    const now = performance.now();
    recordClientSpan(
      TAB_HEALTH_OP,
      windowStart,
      now,
      tabHealthAttributes({
        jsHeapUsedBytes: jsHeapUsedBytes(),
        domNodes: document.getElementsByTagName("*").length,
        mountedTabs: document.querySelectorAll(`[${TAB_WORKSPACE_ATTR}] > section`).length,
        iframes: document.getElementsByTagName("iframe").length,
        longTaskMs: longTasksSupported ? longTaskMs : null,
        windowMs: now - windowStart,
        hidden,
      }),
    );
    startWindow();
  };

  const timer = setInterval(() => {
    if (document.visibilityState === "visible") sample(false);
  }, TAB_HEALTH_INTERVAL_MS);
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") sample(true);
    else startWindow();
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    observer?.disconnect();
  };
}
