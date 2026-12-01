// Not in the open-source edition. Private source: same path.
// No Marketplace email links in this edition: a `/go` link opens Studio home.
import { STUDIO_HOME_PATH } from "./new-task-draft";

export const GO_LINK_ROUTE = "/go/:type/:id?";

export function resolveGoLink(_link: { type?: string | undefined; id?: string | undefined }): string {
  return STUDIO_HOME_PATH;
}
