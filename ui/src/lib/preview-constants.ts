/**
 * Shared constants for the generated-artifact iframe preview.
 *
 * These values cross the parent ↔ iframe boundary: the height-reporter and
 * arrow-key relay scripts are serialized into the iframe `srcDoc`, while the
 * parent component (`GeneratedArtifactPreview`, `AgentV2Page`) listens for the
 * matching `postMessage` payloads. The literals MUST be identical on both
 * sides, so they live here once instead of being hand-duplicated.
 */

/**
 * `postMessage` `type` the iframe sends to report its measured document height.
 *
 * The arrow-key relay message type lives in `preview-arrow-relay.ts`
 * (`PREVIEW_ARROW_MESSAGE_TYPE`) alongside its relay script and type guards.
 */
export const PREVIEW_HEIGHT_MESSAGE_TYPE = "somic:artifact-preview-height";

/**
 * Marks an image whose protected asset could not be safely inlined and must
 * finish loading by URL inside the sandboxed preview.
 */
export const PREVIEW_LINKED_IMAGE_ATTRIBUTE = "data-somic-preview-linked-image";

/**
 * Delays (ms after iframe load) at which the parent re-measures document height.
 * Late ticks catch async content (fonts, images, lazy layout) that changes
 * height after the initial `load`. Used both by the injected reporter script and
 * the parent's `ResizeObserver` fallback timers.
 */
export const ARTIFACT_MEASURE_INTERVALS_MS = [100, 400, 1200, 2500] as const;
