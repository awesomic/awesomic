/**
 * A workspace image that never loaded was invisible: the publication gave up,
 * the surface rendered an empty box, and nothing was recorded anywhere. The
 * next report could not say which of the failures it was.
 *
 * This bounded counter makes the failure class an operational signal. Only the
 * failure kind is emitted — never a path, a URL, a user id or a server body —
 * and the kind is a closed enum, so the cardinality stays bounded.
 */
import * as Sentry from "@sentry/react";
import type { WorkspaceFailureKind } from "./workspace-failure";

const WORKSPACE_IMAGE_PUBLICATION_FAILED_METRIC = "workspace_image.publication_failed";

export function recordWorkspaceImagePublicationFailure(failure: WorkspaceFailureKind): void {
  try {
    Sentry.metrics.count(WORKSPACE_IMAGE_PUBLICATION_FAILED_METRIC, 1, {
      attributes: { failure },
    });
  } catch {
    // Observability must never break the chat.
  }
}
