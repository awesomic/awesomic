import { cva } from "class-variance-authority";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useState } from "react";
import { dispatchChatWorkPreviewLayoutWillChange } from "../../lib/chat-tail-follow";
import { RunningStatus } from "./RunningStatus";

interface SummaryDock {
  activePreviewId: string | null;
  /** The composer timer's label; the compact control replaces that timer, so it must say the same thing. */
  runningLabel: string;
  /** Mounts the compact control for one preview; returns the unmount callback. */
  registerControl: (previewId: string) => () => void;
  /** The preview whose compact control is actually on screen, if any. */
  mountedControlId: string | null;
  panelId: string;
  target: HTMLDivElement | null;
  open: boolean;
  expanded: boolean;
  toggle: (trigger: HTMLButtonElement) => void;
  close: () => void;
  toggleExpanded: () => void;
}
const SummaryDockContext = createContext<SummaryDock | null>(null);
export const useDesktopSummaryDock = () => useContext(SummaryDockContext);

const summaryDockVariants = cva("", {
  variants: {
    open: {
      true: "min-h-0 shrink-0 overflow-hidden border-l border-border bg-background",
      false: "hidden",
    },
    expanded: {
      true: "w-summary-panel-expanded",
      false: "w-summary-panel",
    },
  },
});

/** Workspace-local presentation state only. Events and tool pairing stay in AgentChatView. */
export function DesktopReasoningWorkspace({
  enabled,
  activePreviewId,
  runningLabel,
  children,
}: {
  enabled: boolean;
  activePreviewId: string | null;
  runningLabel: string;
  children: ReactNode;
}) {
  const panelId = useId();
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState<{ id: string; trigger: HTMLButtonElement } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [mountedControlId, setMountedControlId] = useState<string | null>(null);
  const registerControl = useCallback((previewId: string) => {
    setMountedControlId(previewId);
    return () => setMountedControlId((current) => (current === previewId ? null : current));
  }, []);
  const open = enabled && activePreviewId !== null && selection?.id === activePreviewId;
  const close = useCallback(() => {
    if (selection?.trigger.isConnected) {
      dispatchChatWorkPreviewLayoutWillChange(selection.trigger);
      selection.trigger.focus({ preventScroll: true });
    }
    setSelection(null);
    setExpanded(false);
  }, [selection]);
  useEffect(() => {
    if (selection && (!enabled || selection.id !== activePreviewId)) close();
  }, [activePreviewId, close, enabled, selection]);
  const toggle = useCallback(
    (trigger: HTMLButtonElement) => {
      dispatchChatWorkPreviewLayoutWillChange(trigger);
      setSelection((current) =>
        current?.id === activePreviewId || !activePreviewId ? null : { id: activePreviewId, trigger },
      );
      setExpanded(false);
    },
    [activePreviewId],
  );
  const toggleExpanded = useCallback(() => {
    if (selection?.trigger.isConnected) dispatchChatWorkPreviewLayoutWillChange(selection.trigger);
    setExpanded((value) => !value);
  }, [selection]);
  const dock = useMemo(
    () =>
      enabled
        ? {
            activePreviewId,
            runningLabel,
            registerControl,
            mountedControlId,
            panelId,
            target,
            open,
            expanded,
            toggle,
            close,
            toggleExpanded,
          }
        : null,
    [
      activePreviewId,
      close,
      enabled,
      expanded,
      mountedControlId,
      open,
      panelId,
      registerControl,
      runningLabel,
      target,
      toggle,
      toggleExpanded,
    ],
  );
  return (
    <SummaryDockContext.Provider value={dock}>
      {children}
      <div ref={setTarget} hidden={!open} className={summaryDockVariants({ open, expanded })} />
    </SummaryDockContext.Provider>
  );
}

/** Keep the original composer status on phones and until a compact desktop control is mounted. */
export function ChatRunningStatus({
  visible,
  startedAtMs,
  label,
}: {
  visible: boolean;
  startedAtMs: number | null;
  label: string;
}) {
  const dock = useDesktopSummaryDock();
  if (!visible || startedAtMs === null || dock?.mountedControlId) return null;
  return (
    <div className="shrink-0 px-3 pt-1">
      <div className="mx-auto w-full not-phone:max-w-3xl">
        <RunningStatus startedAtMs={startedAtMs} label={label} />
      </div>
    </div>
  );
}
