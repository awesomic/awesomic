import { type ReactElement, type ReactNode, useState } from "react";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import { copyText } from "@/lib/clipboard";
import { CheckIcon, CopyIcon } from "../icons";
import { Button, DeferredTooltip } from "../ui";

/**
 * The corner Copy button a chat reply puts on a block the user takes elsewhere:
 * a code block, or a copy-ready section. Always visible, so it works on touch.
 */
export function CornerCopyButton({ text, label }: { text: string; label: string }): ReactElement {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const outcome = await copyText(text);
    setCopied(outcome === "copied");
    if (outcome === "copied") window.setTimeout(() => setCopied(false), 1400);
    // The text is on screen, so the toast only says how to copy it by hand.
    else showManualCopyToast(null);
  };

  return (
    <DeferredTooltip side="bottom" content={copied ? "Copied" : "Copy"}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="absolute right-2.5 top-2.5 size-8! rounded-md text-muted-foreground after:absolute after:-inset-1.5 md:right-3 md:top-3 md:size-7! after:content-[''] hover:bg-muted hover:text-foreground"
        aria-label={copied ? "Copied" : label}
        onClick={handleCopy}
      >
        {copied ? <CheckIcon className="size-4" /> : <CopyIcon className="size-4" />}
      </Button>
    </DeferredTooltip>
  );
}

/**
 * A section of an agent reply set off between two horizontal rules — the text
 * the agent hands over to paste elsewhere. It shows as its own card whose Copy
 * button copies just this text, not the reply's intro or outro.
 */
export function CopyReadyBlock({ copyText: text, children }: { copyText: string; children: ReactNode }): ReactElement {
  return (
    <div className="copy-ready-block relative" data-copy-ready-block="">
      {children}
      <CornerCopyButton text={text} label="Copy text" />
    </div>
  );
}
