import { Monitor } from "lucide-react";
import type { ReactElement } from "react";
import type { RuntimeBackendKind } from "../../api/agent-session";
import { CLOUD_RUNNER_BACKEND_KIND } from "../../lib/cloud-runner-kind";
import { instanceUiDefaults } from "../../lib/instance-ui-defaults";

/**
 * Where a turn actually ran.
 *
 * Issue #1797 asks the transcript to show the runtime next to the requested and
 * effective route. It is deliberately NOT rendered inside
 * `RouteProvenanceNotice`: that notice anchors on the user message and only
 * appears when a substitution happened, while the runtime is known later (after
 * acquisition), is carried on the lifecycle row, and is worth showing whether or
 * not anything was substituted.
 *
 * Absent means "not recorded" — never "host". A turn from before this shipped,
 * or one that failed before acquiring a runtime, renders nothing rather than
 * claiming it ran locally.
 */
const RUNTIME_COPY: Record<RuntimeBackendKind, string> = {
  vercel: "Ran in an isolated cloud sandbox",
  digitalocean: "Ran on your project's own machine",
  [CLOUD_RUNNER_BACKEND_KIND]: "Ran on your project's own machine",
  host: `Ran on ${instanceUiDefaults.hostRuntimeName}`,
};

export function RuntimeProvenanceLine({
  runtime,
  className,
}: {
  runtime: RuntimeBackendKind;
  /** Replaces the default chip look, for a line that sits inside another row. */
  className?: string;
}): ReactElement {
  return (
    <div
      data-testid="runtime-provenance-line"
      data-runtime-backend={runtime}
      role="status"
      className={
        className ??
        "inline-flex max-w-4/5 items-center gap-1.5 rounded-md bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground"
      }
    >
      {runtime === "host" ? <Monitor aria-hidden="true" className="size-3.5 shrink-0" /> : null}
      {/* An unmapped value renders as itself: a raw token cannot mislead, a
          confident wrong name can. */}
      {RUNTIME_COPY[runtime] ?? runtime}
    </div>
  );
}
