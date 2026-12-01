import type { GalleryItem } from "../api/gallery";

const TREND_ARTIFACT_PATH =
  /(?:^|\s)\/showcase\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/i;

export function buildTrendCopyPrompt(item: Pick<GalleryItem, "id" | "title">): string {
  return `Remix “${item.title.trim()}” from this project.\n/showcase/${item.id}`;
}

export function extractTrendItemIdFromPrompt(prompt: string): string | null {
  return prompt.match(TREND_ARTIFACT_PATH)?.[1] ?? null;
}

export function extractTrendRemixReference(prompt: string): { id: string; title: string | null; text: string } | null {
  const id = extractTrendItemIdFromPrompt(prompt);
  if (!id) return null;
  const title = prompt.match(/Remix [“"]([^”"]+)[”"] from this project\./)?.[1] ?? null;
  const text = prompt
    .replace(/(?:^|\n)Remix [“"][^”"]+[”"] from this project\.\n\/showcase\/[0-9a-f-]{36}(?=\n|$)/i, "")
    .trim();
  return { id, title, text };
}
