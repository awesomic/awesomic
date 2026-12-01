import { FileText } from "lucide-react";
import type { resolveDocCitation } from "../../lib/docs-links";

type DocCitation = NonNullable<ReturnType<typeof resolveDocCitation>>;

/** A `doc:<id>` the agent cites: the article's title with a page mark, opening the public doc. */
export function DocCitationLink({ citation }: { citation: DocCitation }) {
  return (
    <a href={citation.href} target="_blank" rel="noreferrer noopener" data-doc-citation={citation.id}>
      <FileText aria-hidden className="mr-1 inline-block size-3 align-[calc(0.36em_-_6px)] opacity-60" />
      {citation.title}
    </a>
  );
}
