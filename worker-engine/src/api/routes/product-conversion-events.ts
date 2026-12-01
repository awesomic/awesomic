// Not in the open-source edition. Private source: same path.
import { notInstalledAsyncHandlers } from "@/ee/not-installed.ts";

export function createProductConversionEventRoutes(..._deps: unknown[]) {
  return notInstalledAsyncHandlers(["createEvent"]);
}
