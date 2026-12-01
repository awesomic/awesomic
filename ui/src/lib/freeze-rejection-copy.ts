import type { FreezeRejection } from "@/api/gallery";

/** Plain-language fix for each preflight rejection code the submit endpoint can return. */
export function describeFreezeRejection({ code, ref, scheme }: FreezeRejection): string {
  switch (code) {
    case "GALLERY_PREFLIGHT_ROOT_ABSOLUTE":
      return `"${ref}" starts with "/", so it points at the site root instead of your project. Link to it without the leading "/" (for example images/photo.png).`;
    case "GALLERY_PREFLIGHT_PROTOCOL_RELATIVE":
      return `"${ref}" starts with "//". Use a full https:// address, or a file inside your project.`;
    case "GALLERY_PREFLIGHT_REJECTED_SCHEME":
      return `"${ref}" points at a file on your own computer${scheme ? ` (${scheme}:)` : ""}. Add the file to the project and link to it by its project path.`;
    case "GALLERY_PREFLIGHT_TRAVERSAL":
      return `"${ref}" reaches outside your project folder. Move the file into the project.`;
    case "GALLERY_PREFLIGHT_NON_CANONICAL_PATH":
      return `"${ref}" has a file name Trends can't publish. Rename it without ? # % & : * < > " | and without a dot or space at the start, keep the path under 200 characters, then update the reference.`;
    case "GALLERY_PREFLIGHT_CASE_COLLISION":
      return `"${ref}" differs from another file in your project only by capital letters. Rename one of them, then update the reference.`;
    case "GALLERY_PREFLIGHT_MISSING_DEPENDENCY":
      return `"${ref}" is used by the page but isn't in your project.`;
    case "GALLERY_PREFLIGHT_UNSHAREABLE_TYPE":
      return `"${ref}" is a file type a showcase can't carry. Remove the reference if the page doesn't need it.`;
    case "GALLERY_PREFLIGHT_ENTRY_MISSING":
    case "GALLERY_PREFLIGHT_ENTRY_UNREADABLE":
      return `The shared page "${ref}" couldn't be read. Check that the file still exists and is shared.`;
    default:
      return `"${ref}" can't be included in a showcase.`;
  }
}
