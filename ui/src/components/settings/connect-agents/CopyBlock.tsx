import { Check, Copy } from "lucide-react";
import type { ComponentProps, ReactNode, RefObject } from "react";
import { useRef } from "react";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import { Button } from "@/components/ui";
import { useClipboard } from "@/hooks/use-clipboard";

export function CopyButton({
  value,
  label,
  targetRef,
  children,
  variant = "outline",
  size = "sm",
}: {
  value: string;
  label?: string;
  targetRef?: RefObject<HTMLElement | null>;
  children?: ReactNode;
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
}) {
  const { copy, copied } = useClipboard();
  const copyOrExplain = async () => {
    const target = targetRef?.current ?? null;
    // A visible value is left selected by the hook, so the toast only says how to copy it;
    // a value that is not on screen (a prompt) rides along in the toast itself.
    if ((await copy(value, target)) === "failed") showManualCopyToast(target ? null : value);
  };
  return (
    <div className="shrink-0">
      <Button
        type="button"
        size={size}
        variant={variant}
        aria-label={label ?? "Copy command"}
        onClick={() => void copyOrExplain()}
      >
        {copied ? (
          <>
            <Check aria-hidden className="size-4" />
            Copied
          </>
        ) : (
          (children ?? (
            <>
              <Copy aria-hidden className="size-4" />
              Copy
            </>
          ))
        )}
      </Button>
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}

export function CopyBlock({
  children,
  value,
  label = "Copy command",
}: {
  children?: ReactNode;
  value: string;
  label?: string;
}) {
  const valueRef = useRef<HTMLElement>(null);
  return (
    <div className="flex items-start gap-2 rounded-md border bg-muted/30 p-3">
      <code ref={valueRef} tabIndex={-1} className="min-w-0 flex-1 whitespace-pre-wrap break-all text-xs">
        {children ?? value}
      </code>
      <CopyButton value={value} label={label} targetRef={valueRef} />
    </div>
  );
}
