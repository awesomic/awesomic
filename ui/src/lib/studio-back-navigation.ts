/** React Router stores the current BrowserRouter entry index in history state. */
export function hasStudioBackEntry(historyState: unknown): boolean {
  if (!historyState || typeof historyState !== "object") return false;
  const index = (historyState as { idx?: unknown }).idx;
  return typeof index === "number" && Number.isFinite(index) && index > 0;
}
