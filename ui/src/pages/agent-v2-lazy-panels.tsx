import { type ComponentProps, Suspense } from "react";
import { Skeleton } from "@/components/ui";
import { lazyPage } from "@/lib/lazy-page";

const AgentVideoRouteView = lazyPage(() =>
  import("./agent-video-view").then((m) => ({ default: m.AgentVideoRouteView })),
);
const ProjectSettingsContent = lazyPage(() =>
  import("./ProjectSitesPage").then((m) => ({ default: m.ProjectSettingsContent })),
);
const ServerRuntimePanel = lazyPage(() =>
  import("@/components/agent-runtime/ServerRuntimePanel").then((m) => ({ default: m.ServerRuntimePanel })),
);

/** The chat's Video Studio view, with the route's own selection in it. */
export function LazyAgentVideoRouteView(props: ComponentProps<typeof AgentVideoRouteView>) {
  return (
    <Suspense fallback={<Skeleton className="h-full w-full" />}>
      <AgentVideoRouteView {...props} />
    </Suspense>
  );
}

export function LazyProjectSettingsContent(props: ComponentProps<typeof ProjectSettingsContent>) {
  return (
    <Suspense fallback={<Skeleton className="h-full w-full" />}>
      <ProjectSettingsContent {...props} />
    </Suspense>
  );
}

/** The project's own server, without the purchase path. The chat and the project page share it. */
export function LazyServerRuntimePanel(props: ComponentProps<typeof ServerRuntimePanel>) {
  return (
    <Suspense fallback={<Skeleton className="h-full w-full" />}>
      <ServerRuntimePanel {...props} />
    </Suspense>
  );
}
