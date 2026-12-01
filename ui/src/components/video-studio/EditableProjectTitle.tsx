import { useEffect, useRef, useState } from "react";
import { Button, Input, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { isHorizontallyClipped } from "@/lib/text-clipping";
import { cn } from "@/lib/utils";
import { commitTitle } from "./editable-title-utils";

export interface EditableProjectTitleProps {
  value: string;
  onSave: (next: string) => void | Promise<void>;
  editing?: boolean;
  onEditingChange?: (editing: boolean) => void;
  className?: string;
  inputClassName?: string;
  ariaLabel?: string;
  /** Show the full title in a Tooltip once the row is too narrow to spell it out. Needs a TooltipProvider above. */
  tooltipWhenTruncated?: boolean;
}

export function EditableProjectTitle({
  value,
  onSave,
  editing,
  onEditingChange,
  className,
  inputClassName,
  ariaLabel,
  tooltipWhenTruncated = false,
}: EditableProjectTitleProps) {
  const isControlled = editing !== undefined;
  const [internalEditing, setInternalEditing] = useState(false);
  const isEditing = isControlled ? !!editing : internalEditing;
  const [draft, setDraft] = useState(value);
  const inputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const prevEditing = useRef(isEditing);
  const [clipped, setClipped] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new title can overflow a span whose box keeps its size, which ResizeObserver never reports; leaving edit mode mounts a new span to observe
  useEffect(() => {
    const el = textRef.current;
    if (!tooltipWhenTruncated || isEditing || !el) return;
    const measure = () => {
      if (!el.isConnected) return;
      setClipped(isHorizontallyClipped(el.scrollWidth, el.clientWidth));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [tooltipWhenTruncated, value, isEditing]);

  const setEditing = (next: boolean) => {
    if (!isControlled) setInternalEditing(next);
    onEditingChange?.(next);
  };

  useEffect(() => {
    if (isEditing && !prevEditing.current) {
      setDraft(value);
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    prevEditing.current = isEditing;
  }, [isEditing, value]);

  const commit = () => {
    const next = commitTitle(value, draft);
    if (next !== null) void onSave(next);
    setEditing(false);
  };

  const cancel = () => {
    setDraft(value);
    setEditing(false);
  };

  if (isEditing) {
    return (
      <Input
        ref={inputRef}
        value={draft}
        aria-label={ariaLabel ?? "Project title"}
        maxLength={120}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            cancel();
          }
        }}
        onBlur={commit}
        onClick={(e) => e.stopPropagation()}
        // `.cn-input` pins text-sm/md:text-xs at (0,2,0), and tailwind-merge drops an
        // earlier `text-*` when a caller passes one — so the title's own size goes last.
        className={cn(inputClassName, "text-sm! font-semibold")}
      />
    );
  }

  if (isControlled) {
    return <span className={className}>{value}</span>;
  }

  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => setEditing(true)}
      title={clipped ? undefined : "Rename"}
      aria-label={`Rename project — current title ${value}`}
      // `.cn-button-size-sm` pins h-6/text-xs/px-2 at (0,2,0); the title has to size to
      // its own type, and its padding stays Mira's — a plain px-1 here would never win.
      className={cn("h-auto! min-h-7 cursor-text justify-start py-0.5", className)}
    >
      {/* Type lives on the span: `.cn-button` pins text-xs/font-medium, and a `text-sm`
          on the Button is also what tailwind-merge drops against the caller's className. */}
      <span ref={textRef} className="min-w-0 truncate text-sm font-semibold">
        {value}
      </span>
    </Button>
  );

  if (!tooltipWhenTruncated) return trigger;

  // The Tooltip wrapper is unconditional: swapping it in and out around the trigger
  // remounts the measured span, which then reports a detached 0×0 box and flips
  // `clipped` straight back off. Only the content is conditional.
  return (
    <Tooltip>
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      {clipped ? (
        <TooltipContent side="bottom" className="max-w-72">
          {value}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}
