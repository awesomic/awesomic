import type { ComposioDetailItem } from "./composio-client.ts";

export interface ComposioToolkitDetail {
  toolkit: string;
  actions: ComposioDetailItem[];
  triggers: ComposioDetailItem[];
}

const COMPOSIO_DETAIL_TTL_MS = 24 * 60 * 60 * 1_000;

export function createComposioDetailCache() {
  const entries = new Map<string, { value: ComposioToolkitDetail; expiresAt: number }>();

  return {
    get(toolkit: string): ComposioToolkitDetail | null {
      const entry = entries.get(toolkit);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        entries.delete(toolkit);
        return null;
      }
      return entry.value;
    },
    set(toolkit: string, value: ComposioToolkitDetail): void {
      entries.set(toolkit, { value, expiresAt: Date.now() + COMPOSIO_DETAIL_TTL_MS });
    },
  };
}

export type ComposioDetailCache = ReturnType<typeof createComposioDetailCache>;
