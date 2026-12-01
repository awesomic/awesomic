import { cva } from "class-variance-authority";
import { type ReactElement, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "@/components/ui";

/**
 * One look for every image a chat shows — an agent's `![alt](path)`, a generated
 * image, a person's attachment. The frame itself (rounded corners, hairline edge,
 * zoom cursor) is the Mira `Button` variant `media`; these variants only size it.
 *
 * `single` keeps the natural aspect ratio inside a height cap; `compact` is the
 * same at a smaller cap, for an attachment inside a message bubble. `tile` is a
 * square cell of a `ChatImageGrid`, cropped to fill; the viewer shows it whole.
 */
export const chatImageFrameVariants = cva("relative block max-w-full whitespace-normal", {
  variants: {
    layout: {
      single: "w-fit",
      compact: "w-fit",
      tile: "aspect-square w-full",
    },
  },
  defaultVariants: { layout: "single" },
});

export const chatImageVariants = cva("block", {
  variants: {
    layout: {
      single: "h-auto max-h-120 w-auto max-w-full object-contain phone:max-h-112",
      compact: "h-auto max-h-80 w-auto max-w-full object-contain",
      tile: "size-full object-cover",
    },
  },
  defaultVariants: { layout: "single" },
});

/** The loading block an image holds until its bytes decode. */
export const chatImagePlaceholderVariants = cva("rounded-xl", {
  variants: {
    layout: {
      single: "h-56 w-80 max-w-full",
      compact: "h-40 w-56 max-w-full",
      tile: "aspect-square w-full",
    },
  },
  defaultVariants: { layout: "single" },
});

export type ChatImageLayout = "single" | "compact" | "tile";

/** Two or three columns, so a set of images reads as one gallery, not a stack. */
const chatImageGridVariants = cva("grid w-full gap-1.5", {
  variants: {
    columns: {
      2: "grid-cols-2",
      3: "grid-cols-3",
    },
  },
});

/** Columns for `count` images: pairs side by side, four as a 2×2, otherwise rows of three. */
export function chatImageGridColumns(count: number): 2 | 3 {
  return count === 2 || count === 4 ? 2 : 3;
}

/** Layout for an image in a set of `count`: one keeps its shape, more become tiles. */
export function chatImageLayoutFor(count: number, lone: "single" | "compact" = "single"): ChatImageLayout {
  return count > 1 ? "tile" : lone;
}

export function ChatImageGrid({
  count,
  className,
  children,
}: {
  count: number;
  className?: string;
  children?: ReactNode;
}): ReactElement {
  // A lone image is not a gallery: it keeps its own width instead of a grid cell.
  if (count < 2) return <div className={className}>{children}</div>;
  return (
    <div className={cn(chatImageGridVariants({ columns: chatImageGridColumns(count) }), className)}>{children}</div>
  );
}

/** Video formats a chat plays inline; anything else stays a link or a file row. */
const CHAT_VIDEO_PATH = /\.(mp4|webm|mov|m4v)$/i;

export function isChatVideo(nameOrPath: string, mimeType?: string | null): boolean {
  return (mimeType ?? "").toLowerCase().startsWith("video/") || CHAT_VIDEO_PATH.test(nameOrPath);
}

/** Re-requests a video whose first bytes 404 while its file is still being published. */
const CHAT_VIDEO_RETRY_DELAYS_MS = [1500, 4000];

/**
 * A video in the same frame as chat images: rounded, inset hairline edge, natural
 * shape. It plays in place with the browser's own controls, full screen included.
 * A file still publishing is re-requested; one that never plays (missing, or a
 * codec this browser lacks) becomes a link to open the file instead of a dead player.
 */
export function ChatVideo({
  src,
  label,
  openUrl,
  layout = "single",
  className,
}: {
  src: string;
  label: string;
  /** Where the fallback link opens the file. */
  openUrl: string;
  layout?: "single" | "compact";
  className?: string;
}): ReactElement {
  const [attempt, setAttempt] = useState({ src, retry: 0, failed: false });
  const retryTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(retryTimer.current), []);
  const current = attempt.src === src ? attempt : { src, retry: 0, failed: false };
  if (current.failed) {
    return (
      <a
        href={openUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          "block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground",
          className,
        )}
      >
        Open {label}
      </a>
    );
  }
  const retryUrl = current.retry === 0 ? src : `${src}${src.includes("?") ? "&" : "?"}video_retry=${current.retry}`;
  // A block `span`, not a `div`: an embedded video sits inside the reply's paragraph.
  return (
    <span
      className={cn(
        "relative block w-fit max-w-full overflow-hidden rounded-xl bg-muted after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-foreground/10 after:ring-inset",
        className,
      )}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: chat videos are the person's or agent's own files; no caption track exists. */}
      <video
        key={retryUrl}
        src={retryUrl}
        controls
        playsInline
        preload="metadata"
        aria-label={label}
        title={label}
        className={chatImageVariants({ layout })}
        onError={() => {
          const delay = CHAT_VIDEO_RETRY_DELAYS_MS[current.retry];
          if (delay === undefined) {
            setAttempt({ src, retry: current.retry, failed: true });
            return;
          }
          retryTimer.current = window.setTimeout(
            () => setAttempt({ src, retry: current.retry + 1, failed: false }),
            delay,
          );
        }}
      />
    </span>
  );
}
