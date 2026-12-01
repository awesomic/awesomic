import { resolveSlideArtboard } from "./presentation-canvas-helpers";
import type { PreviewNavigationEntry, PreviewSlideDeck } from "./preview-navigation";

export interface PhoneDeckPreview {
  /** True when a phone is looking at a presentation bundle. */
  isPhoneDeck: boolean;
  /** Canonical artboard for the deck; `null` unless this is a phone deck. */
  slideArtboard: { width: number; height: number } | null;
  /** Every slide in display order; empty unless this is a phone deck. */
  deckEntries: readonly PreviewNavigationEntry[];
}

export function resolvePhoneDeckPreview({
  isPhoneSurface,
  isHtmlPreview,
  deck,
  selectedPath,
}: {
  isPhoneSurface: boolean;
  isHtmlPreview: boolean;
  deck: PreviewSlideDeck | null;
  selectedPath: string | null;
}): PhoneDeckPreview {
  const isPhoneDeck =
    isPhoneSurface &&
    isHtmlPreview &&
    deck !== null &&
    selectedPath !== null &&
    deck.entries.some((entry) => entry.path === selectedPath);
  return {
    isPhoneDeck,
    slideArtboard: isPhoneDeck ? resolveSlideArtboard(null) : null,
    deckEntries: isPhoneDeck && deck ? deck.entries : [],
  };
}
