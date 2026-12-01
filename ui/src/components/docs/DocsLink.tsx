import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { buildDocsHref, type DocsTopicId } from "../../lib/docs-links";
import { cn } from "../ui/cn";

export function DocsLink({
  topic,
  children = "Learn more",
  className,
}: {
  topic: DocsTopicId;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <a
      href={buildDocsHref(topic)}
      target="_blank"
      rel="noreferrer noopener"
      className={cn(
        "inline-flex items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline",
        className,
      )}
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}
