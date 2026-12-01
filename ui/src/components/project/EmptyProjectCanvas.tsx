import { type ReactNode, useCallback, useState } from "react";
import { OnboardingTiles } from "@/components/project/OnboardingTiles";
import { cn } from "@/components/ui/cn";
import { DocsLink } from "../docs/DocsLink";

/**
 * First-run root canvas — dead-center onboarding tiles with a terracotta
 * drop-zone-pulse on the frame while a file is dragged anywhere over it.
 * When the user drops, `onFiles` fires and the owner decides what to do
 * (create a project, upload into an existing one, etc).
 *
 * FINAL-PLAN §4.4 + §4.5. Visual-only shell: no project / upload logic
 * lives here so it can be reused for both `/projects` (empty) and
 * `/projects/:id` (empty) states.
 */

export interface EmptyProjectCanvasProps {
  onFiles: (files: File[]) => void;
  onCreateChat?: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Disables drag affordance (e.g. while an upload-in-progress is still pending). */
  disabled?: boolean;
}

function stopDrag(e: React.DragEvent) {
  e.preventDefault();
  e.stopPropagation();
}

export function EmptyProjectCanvas({
  onFiles,
  onCreateChat,
  title,
  subtitle,
  disabled = false,
}: EmptyProjectCanvasProps) {
  const [isDragging, setIsDragging] = useState(false);

  const onDragEnter = useCallback(
    (e: React.DragEvent) => {
      if (disabled) return;
      stopDrag(e);
      if (e.dataTransfer.types.includes("Files")) setIsDragging(true);
    },
    [disabled],
  );
  const onDragOver = useCallback(
    (e: React.DragEvent) => {
      if (disabled) return;
      stopDrag(e);
    },
    [disabled],
  );
  const onDragLeave = useCallback((e: React.DragEvent) => {
    stopDrag(e);
    // Only clear when leaving the canvas itself, not a child.
    if (e.currentTarget === e.target) setIsDragging(false);
  }, []);
  const onDrop = useCallback(
    (e: React.DragEvent) => {
      if (disabled) return;
      stopDrag(e);
      setIsDragging(false);
      const files = Array.from(e.dataTransfer.files);
      if (files.length > 0) onFiles(files);
    },
    [disabled, onFiles],
  );

  return (
    <section
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className="keep-fade relative flex min-h-[70vh] animate-in fade-in items-center justify-center duration-300 ease-[var(--ease-out)]"
      aria-label="Drop files to create a project"
    >
      <div
        className={cn(
          "pointer-events-none absolute inset-4 rounded-2xl border-2 border-dashed transition-all duration-200",
          isDragging ? "animate-drop-zone-pulse border-dropzone-stroke-active bg-foreground/5" : "border-transparent",
        )}
      />
      <div className="pointer-events-auto relative z-10">
        <OnboardingTiles title={title} subtitle={subtitle} {...(onCreateChat ? { onCreateChat } : {})} />
        <div className="mt-4 text-center">
          <DocsLink topic="first-generation">Learn how to start a project</DocsLink>
        </div>
      </div>
      {isDragging && (
        <div className="pointer-events-none absolute bottom-6 left-1/2 -translate-x-1/2 rounded-full border border-foreground/30 bg-background/80 px-3 py-1.5 text-xs font-medium text-foreground backdrop-blur">
          Drop to create a project from these files
        </div>
      )}
    </section>
  );
}
