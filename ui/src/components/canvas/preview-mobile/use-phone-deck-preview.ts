import { useMemo } from "react";
import type { ArtifactPreview } from "@/api/artifact-discovery";
import { useMobileViewport } from "@/components/project/recents-mobile/use-mobile-viewport";
import { type PhoneDeckPreview, resolvePhoneDeckPreview } from "@/lib/mobile-deck";
import { type PreviewNavigationSlidePathAuthority, resolvePreviewSlideDeck } from "@/lib/preview-navigation";

interface PhoneDeckPreviewInput {
  previews: ArtifactPreview[];
  selectedPath: string | null;
  authoritativeBundleRoot: string | undefined;
  slidePathAuthority: PreviewNavigationSlidePathAuthority;
  fallbackFilePaths: readonly string[];
  orderedSlidePaths: readonly string[];
  /** Slides only render on the HTML preview path. */
  isHtmlPreview: boolean;
}

/**
 * Everything the page needs to know about "a deck on a phone", in one place.
 *
 * The question is asked count-independently — a one-slide deck is still a deck,
 * and deriving the slide artboard from the switcher's own "more than one entry"
 * gate is what left single-slide decks stretching to the panel. It is also
 * asked only for phones: the split view keeps its own artboard, so the desktop
 * is untouched.
 */
export function usePhoneDeckPreview({
  previews,
  selectedPath,
  authoritativeBundleRoot,
  slidePathAuthority,
  fallbackFilePaths,
  orderedSlidePaths,
  isHtmlPreview,
}: PhoneDeckPreviewInput): PhoneDeckPreview {
  const isPhoneSurface = useMobileViewport();

  const deck = useMemo(
    () =>
      resolvePreviewSlideDeck(previews, selectedPath, {
        authoritativeBundleRoot,
        slidePathAuthority,
        fallbackFilePaths,
        orderedSlidePaths,
      }),
    [authoritativeBundleRoot, fallbackFilePaths, orderedSlidePaths, previews, selectedPath, slidePathAuthority],
  );

  return resolvePhoneDeckPreview({ isPhoneSurface, isHtmlPreview, deck, selectedPath });
}
