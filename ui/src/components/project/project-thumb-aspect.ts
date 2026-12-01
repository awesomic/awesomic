/**
 * The media of a project-style tile (Projects, Video Studio): 4:3, or a flatter
 * 16:9 on a short phone screen. A 4:3 thumbnail as wide as the column is ~330px
 * tall on an iPhone Duo's cover screen (466x678) and ~270px on a phone held
 * sideways (~400-440px tall); either way the first tile fills the screen and
 * its name sits under the floating "New project" button and the tab bar.
 *
 * "Short" is two variants: every phone held sideways (`phone-landscape`) and
 * the Duo's cover screen held upright (`phone-cover`). Every other upright
 * phone (an iPhone SE included), the wide phone shell, iPads and desktop keep
 * 4:3.
 *
 * Literal class strings, so Tailwind's source scan sees every one.
 */
export const PROJECT_THUMB_ASPECT_CLASS = "aspect-[4/3] phone-landscape:aspect-video phone-cover:aspect-video";
