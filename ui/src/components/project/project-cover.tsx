import type { IconSvgElement } from "@hugeicons/react";
import { cva } from "class-variance-authority";
import { AppWindow, FileCode, FileText, Film, Folder, Image, Inbox, type LucideIcon, Table } from "lucide-react";
import type { CSSProperties } from "react";
import {
  BrowserIcon,
  File01Icon,
  Image01Icon,
  InboxIcon,
  SourceCodeIcon,
  TableIcon,
  Video01Icon,
} from "@/components/maia/hugeicons";
import { ScopedIcon } from "@/components/ui";

/* Concentric hairline rings that fade out from the centre. Theme tokens only, so the
 * cover follows light and dark mode. Tailwind has no utility for a repeating radial
 * gradient or a radial mask, hence the inline style. */
const RINGS_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-radial-gradient(circle at 50% 50%, transparent 0 1.6875rem, var(--border) 1.6875rem 1.75rem)",
  maskImage: "radial-gradient(60% 70% at 50% 50%, black 20%, transparent 80%)",
};

/* One glyph per content kind the preview backfill stores for a generation
 * (`task_preview_screenshots.content_kinds`: html, image, markdown, pdf, data, video, code),
 * plus a project with no generations yet (folder) and the team Inbox. Slides are html.
 * `hugeicons: null` draws the Lucide icon under Maia too: the empty project's folder is the
 * one the sidebar's Projects item and the nav rail draw, so it matches Projects in the nav. */
const COVER_GLYPHS = {
  html: { lucide: AppWindow, hugeicons: BrowserIcon },
  image: { lucide: Image, hugeicons: Image01Icon },
  document: { lucide: FileText, hugeicons: File01Icon },
  data: { lucide: Table, hugeicons: TableIcon },
  video: { lucide: Film, hugeicons: Video01Icon },
  code: { lucide: FileCode, hugeicons: SourceCodeIcon },
  empty: { lucide: Folder, hugeicons: null },
  inbox: { lucide: Inbox, hugeicons: InboxIcon },
} as const satisfies Record<string, { lucide: LucideIcon; hugeicons: IconSvgElement | null }>;

type ProjectCoverGlyph = keyof typeof COVER_GLYPHS;

/**
 * The glyph for a project's cover: Inbox first, then the first content kind of its latest
 * generation, a folder when it has no generations. Markdown, pdf and any kind added later
 * read as a document.
 */
export function projectCoverGlyph(inbox: boolean, contentKinds: readonly string[] | undefined): ProjectCoverGlyph {
  if (inbox) return "inbox";
  if (!contentKinds) return "empty";
  switch (contentKinds[0]) {
    case "html":
    case "image":
    case "data":
    case "video":
    case "code":
      return contentKinds[0];
    default:
      return "document";
  }
}

/* `tile` is the card cover (rings, fade, haloed chip); `compact` the list-view thumbnail (bare chip). */
const coverVariants = cva("absolute inset-0 overflow-hidden", {
  variants: { size: { tile: "bg-muted/40", compact: "bg-muted" } },
});
const chipFrameVariants = cva("aspect-square rounded-full", {
  variants: { size: { tile: "w-[29%] bg-background/70 p-2 ring-1 ring-foreground/5", compact: "w-[64%]" } },
});
const glyphVariants = cva("", { variants: { size: { tile: "size-7", compact: "size-3.5" } } });

/**
 * The cover a project shows when it has no preview of its own: a round white chip with a
 * soft halo on fading rings. `compact` is the list-view thumbnail, which drops the rings,
 * the fade and the halo. `contentKinds` comes from the project's latest
 * generation; leave it undefined for a project with no generations yet.
 */
export function ProjectCover({
  inbox = false,
  compact = false,
  contentKinds,
}: {
  inbox?: boolean;
  compact?: boolean;
  contentKinds?: readonly string[] | undefined;
}) {
  const glyphKey = projectCoverGlyph(inbox, contentKinds);
  const glyph = COVER_GLYPHS[glyphKey];
  const size = compact ? "compact" : "tile";
  return (
    <div data-testid="project-cover" data-cover-glyph={glyphKey} aria-hidden className={coverVariants({ size })}>
      {!compact && (
        <>
          <div className="absolute inset-0" style={RINGS_STYLE} />
          <div className="absolute inset-x-0 bottom-0 h-[45%] bg-linear-to-b from-transparent to-muted" />
        </>
      )}
      <div className="absolute inset-0 flex items-center justify-center">
        <div className={chipFrameVariants({ size })}>
          <div className="flex size-full items-center justify-center rounded-full bg-linear-to-b from-background to-muted/50 text-muted-foreground shadow-lg ring-1 ring-foreground/10">
            {glyph.hugeicons ? (
              <ScopedIcon lucide={glyph.lucide} hugeicons={glyph.hugeicons} className={glyphVariants({ size })} />
            ) : (
              <glyph.lucide className={glyphVariants({ size })} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
