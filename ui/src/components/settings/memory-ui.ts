import type { MemoryCategory, MemoryItem } from "@/api/memory";

export const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  preferences: "Preferences",
  profile: "Profile",
  topics: "Topics",
};

export const MEMORY_CATEGORY_ORDER: MemoryCategory[] = ["preferences", "profile", "topics"];

const SOURCE_LABELS: Record<string, string> = {
  agent_explicit: "Saved from your request",
  agent_transfer: "Imported by transfer",
  daily_refresh: "Daily refresh",
  manual_edit: "Added or edited in Settings",
  manual_import: "Imported in Settings",
};

export function memorySourceLabel(sourceKind: string | undefined): string {
  // A source we do not recognise must not be reported as a route the user took themselves.
  return SOURCE_LABELS[sourceKind ?? ""] ?? "Saved by Awesomic";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;
  return `${Number.isInteger(kib) ? kib : kib.toFixed(1)} KB`;
}

export function groupByCategory(items: MemoryItem[]): Array<{ category: MemoryCategory; items: MemoryItem[] }> {
  return MEMORY_CATEGORY_ORDER.map((category) => ({
    category,
    items: items.filter((item) => item.category === category),
  })).filter((group) => group.items.length > 0);
}
