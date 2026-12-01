import { Handle, Position, useNodeId } from "@xyflow/react";
import { Loader2, X } from "lucide-react";
import type { ComponentType, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { toast } from "sonner";
import { useVideoStudioStore } from "../../../stores/video-studio-store";
import { ExclamationTriangleIcon } from "../../icons";
import { Badge } from "../../ui/badge";
import { cn } from "../../ui/cn";

export interface NodeHandleSpec {
  id: string;
  position: Position;
  connected: boolean;
  label: string;
}

export interface NodeCardProps {
  Icon: ComponentType<{ className?: string }>;
  title: string;
  mode?: string;
  selected?: boolean | undefined;
  running?: boolean | undefined;
  error?: string | null | undefined;
  onRetry?: (() => void) | undefined;
  sources?: readonly NodeHandleSpec[];
  targets?: readonly NodeHandleSpec[];
  className?: string;
  children: ReactNode;
}

const NODE_WIDTH = "w-72";

export function NodeCard({
  Icon,
  title,
  mode,
  selected,
  running,
  error,
  onRetry,
  sources,
  targets,
  className,
  children,
}: NodeCardProps) {
  const nodeId = useNodeId();

  const handleDelete = (e: ReactMouseEvent) => {
    e.stopPropagation();
    if (!nodeId) return;
    const snapshot = useVideoStudioStore.getState().deleteNode(nodeId);
    if (!snapshot) return;
    toast("Node deleted", {
      duration: 6000,
      action: {
        label: "Undo",
        onClick: () => useVideoStudioStore.getState().restoreNode(snapshot.node, snapshot.edges),
      },
    });
  };

  const handleSelect = () => {
    if (nodeId) useVideoStudioStore.getState().selectNode(nodeId);
  };

  return (
    <div
      onMouseDownCapture={handleSelect}
      className={cn(
        NODE_WIDTH,
        "group relative flex flex-col rounded-lg border bg-white shadow-sm transition-shadow",
        selected ? "border-accent shadow-hover" : "border-border",
        className,
      )}
    >
      <header className="flex items-center gap-2 border-b border-border px-3 py-2">
        <Icon className="size-4 text-text-secondary" />
        <span className="flex-1 truncate text-[11px] font-semibold uppercase tracking-wide text-text-primary">
          {title}
        </span>
        {mode && (
          <Badge variant="info" size="sm" className="text-[9px]">
            {mode}
          </Badge>
        )}
        {running && <Loader2 className="size-3 animate-spin text-accent" aria-hidden="true" />}
        {running ? (
          <span role="status" aria-live="polite" className="sr-only">
            {title} generation in progress
          </span>
        ) : null}
        {nodeId && (
          <button
            type="button"
            onClick={handleDelete}
            aria-label="Delete node"
            title="Delete node"
            className={cn(
              "nodrag nopan grid size-6 shrink-0 place-items-center rounded text-text-muted transition hover:bg-error/10 hover:text-error focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent",
              selected ? "opacity-100" : "opacity-0 group-hover:opacity-100",
            )}
          >
            <X className="size-3.5" />
          </button>
        )}
      </header>

      <div className="flex flex-col gap-2 px-3 py-2.5">{children}</div>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-1.5 border-t border-border bg-error/10 px-3 py-2 text-[11px] leading-snug text-error"
        >
          <ExclamationTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
          <div className="flex flex-1 flex-col gap-1">
            <span className="break-words">{error}</span>
            {onRetry && (
              <button type="button" onClick={onRetry} className="self-start font-medium underline hover:no-underline">
                Retry
              </button>
            )}
          </div>
        </div>
      )}

      {targets?.map((h) => (
        <Handle
          key={`t-${h.id}`}
          id={h.id}
          type="target"
          position={h.position}
          aria-label={h.label}
          title={h.label}
          className={cn(handleClass, h.connected ? handleConnected : handleEmpty)}
        />
      ))}
      {sources?.map((h) => (
        <Handle
          key={`s-${h.id}`}
          id={h.id}
          type="source"
          position={h.position}
          aria-label={h.label}
          title={h.label}
          className={cn(handleClass, h.connected ? handleConnected : handleEmpty)}
        />
      ))}
      {[...(targets ?? []), ...(sources ?? [])]
        .filter((h) => h.position === Position.Top)
        .map((h) => (
          <span
            key={`cap-${h.id}`}
            aria-hidden="true"
            className="pointer-events-none absolute -top-1 left-1/2 -translate-x-1/2 -translate-y-full whitespace-nowrap rounded bg-text-primary px-1.5 py-0.5 text-[9px] font-medium text-white opacity-0 shadow-soft transition-opacity group-hover:opacity-100"
          >
            {h.label}
          </span>
        ))}
    </div>
  );
}

const handleClass = "!size-6 !border-2 !rounded-full transition-colors";
const handleConnected = "!bg-accent !border-accent";
const handleEmpty = "!bg-white !border-border-strong hover:!border-accent";
