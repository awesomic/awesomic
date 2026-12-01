import { Check, Maximize2 } from "lucide-react";
import { memo, type ReactElement, useRef, useState } from "react";
import { buildFileDownloadUrl } from "../../api/cwd-files";
import type { ImagegenVariant, ImagegenVariantsPayload } from "../../lib/imagegen-tool-result";
import {
  type WorkspaceFailureKind,
  workspaceFailureAllowsRetry,
  workspaceFailurePhrase,
} from "../../lib/workspace-failure";
import { useImageGallery } from "../shared/image-gallery";
import type { ImageViewerItem } from "../shared/image-viewer-modal";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { chatImageFrameVariants } from "./chat-image";
import {
  resolveImageResultDirectory,
  resolveImageResultLink,
  UNSUPPORTED_IMAGE_RESULT_LABEL,
} from "./image-result-link";
import { WorkspaceImageErrorTile } from "./WorkspaceImageErrorTile";
import { WorkspacePublicationImage } from "./WorkspacePublicationImage";
import { lightboxStatusForSurfaces } from "./workspace-image-lightbox-status";

/** How many attempts per file the registry keeps. */
const MAX_SOURCES_PER_PATH = 4;

export const MAX_RENDERED_VARIANTS = 8;

/**
 * 2×2 picker for variant batches returned by mcp__imagegen__generate_image
 * with n>1. Click a variant to feature it full-width; the other variants
 * collapse into a thumbnail strip beneath so the user can still compare.
 *
 * "Picking" is local UI state only — the variant images already exist on
 * disk and the agent doesn't need to know which one the user prefers. If
 * the user wants to iterate, they just say "edit it" in chat and the
 * agent picks up the latest image they referenced.
 */

export interface ImageVariantsCardProps {
  /** Session id for the chat run — required to build authenticated file URLs. */
  sessionId: string;
  payload: ImagegenVariantsPayload;
  elapsedLabel?: string | undefined;
  durationLabel?: string | undefined;
  altText?: string | undefined;
  onFolderClick?: (path: string) => void;
}

function variantKey(variant: ImagegenVariant): string {
  return variant.image_id || variant.url;
}

function variantPublicationKey(sessionId: string, variant: ImagegenVariant, slot: string): string {
  return `${sessionId}\0${variant.url}\0${slot}`;
}

/** The surfaces that can show one variant. Only one set of them is mounted at a time. */
const PUBLICATION_SLOTS = ["featured", "thumbnail", "grid"] as const;

function formatCost(cost: number | undefined): string {
  if (cost === undefined || cost === 0) return "";
  return `$${cost.toFixed(3)}`;
}

export const ImageVariantsCard = memo(function ImageVariantsCard({
  sessionId,
  payload,
  elapsedLabel,
  durationLabel,
  altText,
  onFolderClick,
}: ImageVariantsCardProps): ReactElement {
  const cardRef = useRef<HTMLDivElement>(null);
  // The visible button for each variant: its grid tile, or its thumbnail once a variant is picked.
  const triggersRef = useRef(new Map<string, HTMLElement>());
  // The large featured image is the picked variant's own thumbnail while it is shown.
  const featuredRef = useRef<HTMLButtonElement>(null);
  const [pickedId, setPickedId] = useState<string | null>(null);
  // Keyed by path and source: two surfaces can show the same file at once, and
  // each of them has its own source number. A surface that releases its bytes
  // replaces exactly its own entry, never another surface's working one.
  const [publicationSources, setPublicationSources] = useState<
    ReadonlyMap<string, { path: string; url: string; source: number }>
  >(() => new Map());
  const [variantPublicationStates, setVariantPublicationStates] = useState<
    ReadonlyMap<
      string,
      { phase: "loading" | "loaded" | "exhausted"; failure: WorkspaceFailureKind | null; retryToken: number }
    >
  >(() => new Map());
  // The source each surface showed last, and the authenticated bytes a surface
  // gave up on (a corrupt raster): the lightbox must not open those.
  const lastSourceBySlotRef = useRef(new Map<string, string>());
  const [failedBlobUrls, setFailedBlobUrls] = useState<ReadonlySet<string>>(() => new Set());
  const variants = payload.variants.slice(0, MAX_RENDERED_VARIANTS);
  const picked = variants.find((v) => variantKey(v) === pickedId) ?? null;
  const pickedLink = picked ? resolveImageResultLink(sessionId, picked.url) : null;
  // Picking a variant swaps the grid layout for the featured + thumbnail one, so only one of the two
  // sets of surfaces is ever mounted. The featured branch below guards on this same link and
  // `mountedSlots` reads it too, so the two can never disagree about which surfaces exist.
  const pickedWorkspaceLink = pickedLink?.kind === "workspace" ? pickedLink : null;
  // A surface reports "loading" as it mounts and stops reporting once it unmounts, so an unmounted
  // slot left on "loading" can never advance and would hold the lightbox spinner open after every
  // mounted surface has given up.
  const mountedSlots = pickedWorkspaceLink ? ["featured", "thumbnail"] : ["grid"];
  const pickedPublicationKey = picked ? variantPublicationKey(sessionId, picked, "featured") : null;
  const pickedState = pickedPublicationKey ? variantPublicationStates.get(pickedPublicationKey) : undefined;
  const pickedPhase = pickedState?.phase ?? "loading";
  const pickedFailure = pickedState?.failure ?? null;
  const pickedFailed = pickedPhase === "exhausted";

  function markVariantState(
    key: string,
    phase: "loading" | "loaded" | "exhausted",
    failure?: WorkspaceFailureKind,
  ): void {
    const lastSource = lastSourceBySlotRef.current.get(key);
    if (phase === "exhausted" && lastSource?.startsWith("blob:")) {
      setFailedBlobUrls((current) => (current.has(lastSource) ? current : new Set(current).add(lastSource)));
    }
    setVariantPublicationStates((current) => {
      const known = current.get(key);
      if (known && known.phase === phase && known.failure === (failure ?? null)) return current;
      const next = new Map(current);
      next.set(key, { phase, failure: failure ?? null, retryToken: known?.retryToken ?? 0 });
      return next;
    });
  }

  /** A retry starts a new publication for that slot: a new deadline and a new request. */
  function bumpVariantRetry(key: string): void {
    setVariantPublicationStates((current) => {
      const known = current.get(key);
      const next = new Map(current);
      next.set(key, {
        phase: known?.phase ?? "loading",
        failure: null,
        retryToken: (known?.retryToken ?? 0) + 1,
      });
      return next;
    });
  }

  // Featured, thumbnail and grid surfaces retry the same file independently; the highest retry wins.
  function recordPublicationSource(path: string, url: string, source: number, slotKey: string | null): void {
    if (slotKey) lastSourceBySlotRef.current.set(slotKey, url);
    setPublicationSources((current) => {
      const key = `${path}\0${source}`;
      const known = current.get(key);
      if (known && known.url === url) return current;
      const next = new Map(current);
      next.set(key, { path, url, source });
      // A path keeps its newest attempts only: switching between the grid and
      // the featured view must not grow the registry without end. The bytes
      // that came through the authenticated path are kept whatever their age:
      // another surface may still be showing them.
      const pathEntries = [...next.entries()]
        .filter(([, entry]) => entry.path === path)
        .sort((left, right) => right[1].source - left[1].source);
      const stale = pathEntries.filter(([, entry]) => !entry.url.startsWith("blob:"));
      for (const [staleKey] of stale.slice(MAX_SOURCES_PER_PATH)) next.delete(staleKey);
      return next;
    });
  }

  /**
   * The URL the lightbox opens for a file.
   *
   * The bytes that came through the authenticated path are the ones that
   * worked: the native request may have been denied. So a working source wins
   * over a newer native one, and among equals the newest attempt wins.
   */
  function sourceUrlFor(path: string): string | undefined {
    let bestBlob: { url: string; source: number } | undefined;
    let bestNative: { url: string; source: number } | undefined;
    for (const entry of publicationSources.values()) {
      if (entry.path !== path) continue;
      if (entry.url.startsWith("blob:")) {
        if (failedBlobUrls.has(entry.url)) continue;
        if (!bestBlob || entry.source > bestBlob.source) bestBlob = entry;
      } else if (!bestNative || entry.source > bestNative.source) {
        bestNative = entry;
      }
    }
    return bestBlob?.url ?? bestNative?.url;
  }

  function triggerRef(id: string) {
    return (element: HTMLElement | null) => {
      if (element) triggersRef.current.set(id, element);
    };
  }

  /**
   * Every surface showing a variant loads the same bytes, so the viewer follows the best of their
   * phases. A surface reports "loading" as it mounts and stops reporting once it unmounts, so an
   * unmounted slot still on "loading" can never advance and would hold the spinner open after every
   * mounted surface gave up. A slot that already settled keeps its answer: those bytes were readable,
   * or the file never arrived, and the viewer URL follows the highest retry any surface reached.
   */
  function viewerStatusFor(variant: ImagegenVariant) {
    return lightboxStatusForSurfaces(
      PUBLICATION_SLOTS.flatMap((slot) => {
        const phase = variantPublicationStates.get(variantPublicationKey(sessionId, variant, slot))?.phase;
        return phase === "loading" || phase === undefined ? (mountedSlots.includes(slot) ? ["loading"] : []) : [phase];
      }),
    );
  }

  const viewerItems: ImageViewerItem[] = variants.flatMap((variant) => {
    const link = resolveImageResultLink(sessionId, variant.url);
    if (link.kind !== "workspace") return [];
    const id = variantKey(variant);
    const url = sourceUrlFor(link.path) ?? link.url;
    const name = link.path.split("/").pop() ?? "Generated image";
    return [
      {
        id,
        url,
        name,
        alt: altText ?? name,
        downloadUrl: buildFileDownloadUrl(sessionId, link.path),
        // The file route, never the viewer's `blob:` source: the route keeps
        // its sandbox headers in a new tab.
        openInNewTabUrl: link.url,
        status: viewerStatusFor(variant),
        trigger: () => {
          const featured = featuredRef.current;
          if (id === pickedId && !pickedFailed && featured?.isConnected) return featured;
          const element = triggersRef.current.get(id);
          return element?.isConnected ? element : null;
        },
      },
    ];
  });
  const gallery = useImageGallery(viewerItems, cardRef);

  function openVariant(id: string): void {
    setPickedId(id);
    gallery.open(id);
  }

  const headerCost = formatCost(payload.total_cost_usd);
  const outputDirectory = variants.map((variant) => resolveImageResultDirectory(variant.url)).find(Boolean) ?? null;
  const headerMeta = [
    payload.returned_n != null ? `${payload.returned_n} variants` : null,
    payload.model ?? null,
    headerCost || null,
    durationLabel ?? null,
    elapsedLabel ?? null,
  ]
    .filter(Boolean)
    .join(" · ");
  const outputDirectoryPath = outputDirectory?.replace(/\/+$/, "") ?? null;

  return (
    <div ref={cardRef} className="space-y-2">
      {picked && pickedWorkspaceLink ? (
        <>
          <Button
            ref={featuredRef}
            type="button"
            variant="media"
            size="media"
            onClick={() => gallery.open(variantKey(picked))}
            className={pickedFailed ? "hidden" : cn(chatImageFrameVariants(), "w-full")}
            aria-label="Open featured variant preview"
            aria-haspopup="dialog"
          >
            <WorkspacePublicationImage
              sessionId={sessionId}
              path={pickedWorkspaceLink.path}
              src={pickedWorkspaceLink.url}
              alt={altText ?? "Featured variant"}
              className="block w-full"
              retryToken={pickedState?.retryToken ?? 0}
              onPublicationStateChange={(phase, failure) =>
                pickedPublicationKey && markVariantState(pickedPublicationKey, phase, failure)
              }
              onPublicationSourceChange={(url, retry) =>
                recordPublicationSource(pickedWorkspaceLink.path, url, retry, pickedPublicationKey)
              }
            />
          </Button>
          {pickedFailed ? (
            <WorkspaceImageErrorTile
              cause={pickedFailure ? workspaceFailurePhrase(pickedFailure) : "This file isn't available."}
              canRetry={pickedFailure ? workspaceFailureAllowsRetry(pickedFailure) : true}
              onRetry={() => pickedPublicationKey && bumpVariantRetry(pickedPublicationKey)}
              href={pickedWorkspaceLink.url}
              openLabel="Open featured variant file"
            />
          ) : null}
          <div className="grid grid-cols-4 gap-1.5">
            {variants.map((variant) => {
              const id = variantKey(variant);
              const isPicked = id === pickedId;
              const variantLink = resolveImageResultLink(sessionId, variant.url);
              const variantUrl = variantLink.kind === "workspace" ? variantLink.url : null;
              const variantPath = variantLink.kind === "workspace" ? variantLink.path : null;
              const publicationKey = variantPublicationKey(sessionId, variant, "thumbnail");
              if (!variantUrl || !variantPath) {
                if (variantLink.kind === "unsupported") {
                  return (
                    <span key={id} className="text-studio-chat-meta text-muted-foreground">
                      {UNSUPPORTED_IMAGE_RESULT_LABEL}
                    </span>
                  );
                }
                return (
                  <a
                    key={id}
                    href={variantUrl ?? variantLink.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-studio-chat-meta text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    Open variant file
                  </a>
                );
              }
              const state = variantPublicationStates.get(publicationKey);
              const phase = state?.phase ?? "loading";
              const failed = phase === "exhausted";
              return (
                <div key={id}>
                  <button
                    ref={triggerRef(id)}
                    type="button"
                    onClick={() => openVariant(id)}
                    className={cn(
                      failed ? "hidden" : "relative block w-full overflow-hidden rounded-lg transition-opacity",
                      isPicked ? "ring-2 ring-primary" : "opacity-80 hover:opacity-100",
                    )}
                    aria-label={isPicked ? "Preview featured variant" : "Feature and preview this variant"}
                    aria-pressed={isPicked}
                    aria-haspopup="dialog"
                  >
                    <WorkspacePublicationImage
                      sessionId={sessionId}
                      path={variantPath}
                      src={variantUrl}
                      alt={altText ? `${altText} — variant ${variants.indexOf(variant) + 1}` : ""}
                      className="block aspect-square w-full object-cover"
                      placeholderClassName="aspect-square w-full"
                      retryToken={state?.retryToken ?? 0}
                      onPublicationStateChange={(phase, failure) => markVariantState(publicationKey, phase, failure)}
                      onPublicationSourceChange={(url, retry) =>
                        recordPublicationSource(variantPath, url, retry, publicationKey)
                      }
                    />
                    {isPicked ? (
                      <span className="absolute right-1 top-1 rounded-full bg-primary p-0.5 text-primary-foreground">
                        <Check className="size-3" />
                      </span>
                    ) : null}
                  </button>
                  {failed ? (
                    <WorkspaceImageErrorTile
                      cause={state?.failure ? workspaceFailurePhrase(state.failure) : "This file isn't available."}
                      canRetry={state?.failure ? workspaceFailureAllowsRetry(state.failure) : true}
                      onRetry={() => bumpVariantRetry(publicationKey)}
                      href={variantUrl}
                      openLabel="Open variant file"
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div className="grid grid-cols-2 gap-1.5">
          {variants.map((variant) => {
            const id = variantKey(variant);
            const variantLink = resolveImageResultLink(sessionId, variant.url);
            const variantUrl = variantLink.kind === "workspace" ? variantLink.url : null;
            const variantPath = variantLink.kind === "workspace" ? variantLink.path : null;
            const publicationKey = variantPublicationKey(sessionId, variant, "grid");
            if (!variantUrl || !variantPath) {
              if (variantLink.kind === "unsupported") {
                return (
                  <span key={id} className="text-studio-chat-meta text-muted-foreground">
                    {UNSUPPORTED_IMAGE_RESULT_LABEL}
                  </span>
                );
              }
              return (
                <a
                  key={id}
                  href={variantUrl ?? variantLink.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-studio-chat-meta text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  Open variant file
                </a>
              );
            }
            const state = variantPublicationStates.get(publicationKey);
            const phase = state?.phase ?? "loading";
            const failed = phase === "exhausted";
            return (
              <div key={id}>
                <Button
                  ref={triggerRef(id)}
                  type="button"
                  variant="media"
                  size="media"
                  onClick={() => openVariant(id)}
                  className={failed ? "hidden" : cn(chatImageFrameVariants({ layout: "tile" }), "group")}
                  aria-label="Pick and preview this variant"
                  aria-haspopup="dialog"
                >
                  <WorkspacePublicationImage
                    sessionId={sessionId}
                    path={variantPath}
                    src={variantUrl}
                    alt={altText ? `${altText} — variant ${variants.indexOf(variant) + 1}` : ""}
                    className="block aspect-square w-full object-cover"
                    placeholderClassName="aspect-square w-full"
                    retryToken={state?.retryToken ?? 0}
                    onPublicationStateChange={(phase, failure) => markVariantState(publicationKey, phase, failure)}
                    onPublicationSourceChange={(url, retry) =>
                      recordPublicationSource(variantPath, url, retry, publicationKey)
                    }
                  />
                  <span
                    className="absolute inset-0 flex items-center justify-center bg-background/0 text-foreground opacity-0 transition-opacity group-hover:bg-background/40 group-hover:opacity-100"
                    aria-hidden="true"
                  >
                    <Maximize2 className="size-5" />
                  </span>
                </Button>
                {failed ? (
                  <WorkspaceImageErrorTile
                    cause={state?.failure ? workspaceFailurePhrase(state.failure) : "This file isn't available."}
                    canRetry={state?.failure ? workspaceFailureAllowsRetry(state.failure) : true}
                    onRetry={() => bumpVariantRetry(publicationKey)}
                    href={variantUrl}
                    openLabel="Open variant file"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center justify-between gap-2 text-studio-chat-meta text-muted-foreground">
        <span className="truncate">
          {outputDirectory && onFolderClick && outputDirectoryPath ? (
            <>
              {headerMeta ? `${headerMeta} · ` : null}
              <button
                type="button"
                className="underline underline-offset-2 hover:text-foreground"
                onClick={() => onFolderClick(outputDirectoryPath)}
                aria-label={`Open output folder ${outputDirectoryPath}`}
              >
                {outputDirectory}
              </button>
            </>
          ) : (
            [headerMeta, outputDirectory].filter(Boolean).join(" · ") || "Image variants"
          )}
        </span>
        {picked ? (
          <button
            type="button"
            className="shrink-0 hover:text-foreground"
            onClick={() => setPickedId(null)}
            aria-label="Show all variants"
          >
            Show all
          </button>
        ) : null}
      </div>

      {payload.partial_errors && payload.partial_errors.length > 0 ? (
        <p className="text-studio-chat-meta text-muted-foreground">
          {`${payload.partial_errors.length} variant${payload.partial_errors.length === 1 ? "" : "s"} failed (rest succeeded).`}
        </p>
      ) : null}
      {gallery.viewer}
    </div>
  );
});
