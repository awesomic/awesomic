import { cva } from "class-variance-authority";

/**
 * The one-line notice over the New task composer (talent guidance, a teammate's project access): a quiet
 * row that keeps the prompt its room. Shared so the notices above the composer look like one family.
 */
export const composerNoticeRowVariants = cva(
  "flex items-center border-border/50 bg-background/70 px-3 py-2 text-sm has-[>svg]:gap-x-2.5 *:[svg]:translate-y-0 *:[svg]:text-muted-foreground",
  {
    variants: {
      tone: {
        default: "",
        /** Supporting information, one line: the full sentence stays in the title. */
        muted: "py-1.5 text-muted-foreground",
      },
    },
    defaultVariants: { tone: "default" },
  },
);
