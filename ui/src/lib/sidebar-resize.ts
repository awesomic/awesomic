export const DEFAULT_SIDEBAR_WIDTH_PX = 256;

const SIDEBAR_WORDMARK_MAX_WIDTH_PX = 183; // ceil(16px height * widest wordmark aspect 865/76)
const SIDEBAR_HEADER_LEFT_OFFSET_PX = 20; // measured wordmark left edge from the rail edge
const SIDEBAR_HEADER_TOGGLE_ZONE_PX = 53; // collapse toggle size-7 (28) + right-2 inset (8) + breathing gap (17)
export const MIN_SIDEBAR_WIDTH_PX =
  SIDEBAR_HEADER_LEFT_OFFSET_PX + SIDEBAR_WORDMARK_MAX_WIDTH_PX + SIDEBAR_HEADER_TOGGLE_ZONE_PX;
export const MAX_SIDEBAR_WIDTH_PX = 480;

const MIN_WORKSPACE_WIDTH_PX = 224;

export function clampSidebarWidth(desiredWidth: number, viewportWidth: number): number {
  const finiteDesired = Number.isFinite(desiredWidth) ? desiredWidth : DEFAULT_SIDEBAR_WIDTH_PX;
  const viewportMaximum = Number.isFinite(viewportWidth)
    ? Math.max(MIN_SIDEBAR_WIDTH_PX, viewportWidth - MIN_WORKSPACE_WIDTH_PX)
    : MAX_SIDEBAR_WIDTH_PX;
  const maximum = Math.min(MAX_SIDEBAR_WIDTH_PX, viewportMaximum);
  return Math.round(Math.max(MIN_SIDEBAR_WIDTH_PX, Math.min(finiteDesired, maximum)));
}

export function parseStoredSidebarWidth(raw: string | null, viewportWidth: number): number {
  if (raw === null || raw.trim() === "") return clampSidebarWidth(DEFAULT_SIDEBAR_WIDTH_PX, viewportWidth);
  const parsed = Number(raw);
  return clampSidebarWidth(Number.isFinite(parsed) ? parsed : DEFAULT_SIDEBAR_WIDTH_PX, viewportWidth);
}
