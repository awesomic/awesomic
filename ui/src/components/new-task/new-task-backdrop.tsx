const NEW_TASK_BACKDROP_SRC = "/new-task-bg/hills.webp";
// Same frame at higher resolutions: only screens needing more than 1920 device pixels across
// (QHD, ultrawide, 4K, Retina) download the larger files.
const NEW_TASK_BACKDROP_SRCSET = [
  "/new-task-bg/hills.webp 1920w",
  "/new-task-bg/hills-2880.webp 2880w",
  "/new-task-bg/hills-3840.webp 3840w",
].join(", ");

/**
 * The new-task page's full-bleed still. The page sizes it to the hero; phones centre the photo.
 * Wider layouts scale the photo with the page width, so a bottom anchor drifts the heading onto
 * the grass on large screens. Instead the photo's sky (29% of its width from the top) is pinned
 * behind the heading's line, never lifted so far that the bottom shows a gap. The 7.5rem line is
 * NewTaskPage's hero padding (not-phone:pt-24, 6rem) plus half the heading's line (~1.4rem).
 * On 4K-wide pages the hero shows only a thin band of the photo, so the heading sits lower in the
 * sky (34%), just above the horizon haze, which brings the hills and grass back into view.
 */
export function NewTaskBackdrop() {
  return (
    <img
      src={NEW_TASK_BACKDROP_SRC}
      srcSet={NEW_TASK_BACKDROP_SRCSET}
      sizes="100vw"
      alt=""
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center not-phone:object-[50%_max(100%,calc(7.5rem-29cqw))] not-phone:@min-[3000px]:object-[50%_max(100%,calc(7.5rem-34cqw))]"
    />
  );
}
