type MessageAuthor = { readonly name: string } | { readonly detached: true; readonly name?: string };

interface DetachedMessageAuthor {
  readonly detached: true;
}

export function isDetachedAuthor(author: unknown): author is DetachedMessageAuthor {
  return Boolean(author && typeof author === "object" && "detached" in author && author.detached === true);
}

export function authorDisplayName(author: MessageAuthor | null | undefined): string | null {
  if (!author) return null;
  if (isDetachedAuthor(author)) return "Former teammate";
  return author.name.trim() || null;
}
