import { cva } from "class-variance-authority";
import { ArrowLeft, ArrowRight, Check, Clock, Copy } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { copyWithToast } from "@/components/shared/copy-toast";
import {
  Badge,
  Button,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupText,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui";

const PATH_STEPS = ["Prompt", "Power", "Go"] as const;

const pathStepVariants = cva("flex items-center gap-1 rounded-full px-2 py-0.5 font-medium", {
  variants: {
    state: {
      done: "bg-foreground text-background",
      current: "bg-muted text-foreground ring-1 ring-foreground/20",
      next: "text-muted-foreground",
    },
  },
});

/** Prompt ✓ · Power · Go — the whole path, always visible, the first step already earned. */
export function PathStrip({ stage }: { stage: 2 | 3 }): ReactElement {
  return (
    <ol className="flex items-center gap-2 text-xs" aria-label={`Step ${stage} of 3`}>
      {PATH_STEPS.map((label, index) => {
        const state = index < stage - 1 || stage === 3 ? "done" : index === stage - 1 ? "current" : "next";
        return (
          <li key={label} className="flex items-center gap-2">
            <span className={pathStepVariants({ state })}>
              {state === "done" ? <Check className="size-3" aria-hidden /> : null}
              {label}
            </span>
            {index < PATH_STEPS.length - 1 ? <span aria-hidden className="h-px w-4 bg-border" /> : null}
          </li>
        );
      })}
    </ol>
  );
}

/** The prompt that waits, so nobody wonders whether it was lost. */
export function PinnedPrompt({ prompt }: { prompt: string }): ReactElement | null {
  if (!prompt) return null;
  return (
    <div className="flex items-center gap-2 rounded-lg bg-muted/60 px-3 py-2 text-sm">
      <span className="min-w-0 flex-1 truncate">“{prompt}”</span>
      <Badge variant="secondary">
        <Check aria-hidden /> Saved
      </Badge>
    </div>
  );
}

export function TimeChip({ children }: { children: ReactNode }): ReactElement {
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      <Clock className="size-3" aria-hidden />
      {children}
    </span>
  );
}

export function BackToOptions({ onClick }: { onClick: () => void }): ReactElement {
  return (
    <Button type="button" variant="ghost" size="sm" className="w-fit text-muted-foreground" onClick={onClick}>
      <ArrowLeft aria-hidden /> Other ways
    </Button>
  );
}

/** One way to power the AI: a whole-row button with how long it takes. */
export function PowerOption({
  media,
  title,
  line,
  time,
  onClick,
}: {
  media: ReactNode;
  title: string;
  line: string;
  time: string;
  onClick: () => void;
}): ReactElement {
  return (
    // Padding and the icon tile are explicit: the sheet can mount inside a `style-maia` surface, whose
    // item theme defines neither for the default size.
    <Item asChild variant="outline" className="cursor-pointer gap-3 p-3 text-left hover:bg-muted/50">
      <button type="button" onClick={onClick}>
        <ItemMedia variant="icon" className="size-8 rounded-md bg-muted">
          {media}
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{title}</ItemTitle>
          <ItemDescription>{line}</ItemDescription>
        </ItemContent>
        <ItemActions className="flex-col items-end gap-1">
          <TimeChip>{time}</TimeChip>
          <ArrowRight className="size-4 text-muted-foreground" aria-hidden />
        </ItemActions>
      </button>
    </Item>
  );
}

/** A terminal command with a Copy button. */
export function CopyCommand({ command, label }: { command: string; label: string }): ReactElement {
  return (
    <InputGroup>
      <InputGroupAddon className="mr-auto">
        <InputGroupText>
          <code className="font-mono text-sm text-foreground">{command}</code>
        </InputGroupText>
      </InputGroupAddon>
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          type="button"
          size="xs"
          aria-label={label}
          onClick={() => void copyWithToast(command, "Copied")}
        >
          <Copy aria-hidden /> Copy
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

const microStepNumberVariants = cva("flex size-6 items-center justify-center rounded-full text-xs font-semibold", {
  variants: { done: { true: "bg-foreground text-background", false: "bg-muted text-foreground" } },
});

export function MicroStep({
  n,
  title,
  done = false,
  children,
}: {
  n: number;
  title: string;
  done?: boolean;
  children?: ReactNode;
}): ReactElement {
  return (
    <li className="grid grid-cols-[1.5rem_1fr] gap-x-3 gap-y-1.5">
      <span className={microStepNumberVariants({ done })}>{done ? <Check className="size-3.5" aria-hidden /> : n}</span>
      <span className="self-center text-sm font-medium">{title}</span>
      {children ? <div className="col-start-2 min-w-0">{children}</div> : null}
    </li>
  );
}
