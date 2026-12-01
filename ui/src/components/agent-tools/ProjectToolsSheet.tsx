import { Puzzle } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { McpBinding, McpServer } from "@/api/mcp";
import { getMcpAvailability, listMcpServers } from "@/api/mcp";
import {
  Button,
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Skeleton,
} from "@/components/ui";
import { buildAgentToolsPath } from "@/lib/agent-tools-routes";

interface ToolRow {
  id: string;
  name: string;
  category: string | null;
  activationMode: McpBinding["activationMode"];
}

const ACTIVATION_LABEL: Record<McpBinding["activationMode"], string> = {
  available: "Available",
  auto: "Auto",
  manual_only: "Manual",
};

/** Join scope bindings against the server catalogue so we can show real names. */
function toToolRows(bindings: readonly McpBinding[], servers: readonly McpServer[]): ToolRow[] {
  const byId = new Map(servers.map((server) => [server.id, server]));
  return bindings.map((binding) => {
    const server = byId.get(binding.serverId);
    return {
      id: binding.id,
      name: server?.displayName ?? "Tool",
      category: server?.category ?? null,
      activationMode: binding.activationMode,
    };
  });
}

interface ProjectToolsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  taskId: string | null;
  toolsHref: string;
  label?: string;
  /** Source path so the full Apps page can render a contextual back-arrow. */
  from?: string;
}

/**
 * Controlled tools drawer — the trigger lives in the chat top-bar capabilities
 * menu. Lists the tools enabled for this project/task scope (binding ↔ server
 * catalogue join for names) with a link to the full Apps page.
 */
export function ProjectToolsDrawer({
  open,
  onOpenChange,
  projectId,
  taskId,
  toolsHref,
  label = "Apps",
  from,
}: ProjectToolsDrawerProps) {
  const [rows, setRows] = useState<ToolRow[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    Promise.all([getMcpAvailability({ projectId, taskId }), listMcpServers()])
      .then(([availability, catalogue]) => {
        if (!cancelled) setRows(toToolRows(availability.bindings, catalogue.servers));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, projectId, taskId]);

  return (
    <Drawer direction="right" open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="data-[vaul-drawer-direction=right]:sm:max-w-md">
        <DrawerHeader>
          <DrawerTitle>{label}</DrawerTitle>
          <DrawerDescription>{loading ? "Loading…" : `${rows.length} enabled`}</DrawerDescription>
        </DrawerHeader>

        <div className="flex-1 space-y-2 overflow-y-auto px-4 pb-4">
          {loading ? (
            <>
              <Skeleton className="h-14 rounded-md" />
              <Skeleton className="h-14 rounded-md" />
            </>
          ) : rows.length === 0 ? (
            <p className="rounded-md bg-muted px-3 py-6 text-center text-sm text-muted-foreground">No apps enabled.</p>
          ) : (
            rows.map((row) => (
              <div key={row.id} className="rounded-md border border-border bg-card px-3 py-2.5">
                <div className="text-sm font-medium text-foreground">{row.name}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {[row.category, ACTIVATION_LABEL[row.activationMode]].filter(Boolean).join(" · ")}
                </div>
              </div>
            ))
          )}
        </div>

        <DrawerFooter>
          <Button asChild className="w-full font-normal!">
            <Link to={toolsHref} state={from ? { from } : undefined}>
              Open Apps
            </Link>
          </Button>
          <DrawerClose asChild>
            <Button variant="outline" className="w-full">
              Close
            </Button>
          </DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  );
}

/** Self-contained Apps-triggered tools drawer (project canvas top-bar). */
export function ProjectToolsSheet({ projectId }: { projectId: string }) {
  return <SelfContainedToolsDrawer label="Project apps" projectId={projectId} taskId={null} />;
}

/** Self-contained Apps-triggered tools drawer scoped to a task. */
export function TaskToolsSheet({ taskId, projectId }: { taskId: string; projectId?: string | null }) {
  return <SelfContainedToolsDrawer label="Apps" projectId={projectId ?? null} taskId={taskId} />;
}

function SelfContainedToolsDrawer({
  label,
  projectId,
  taskId,
}: {
  label: string;
  projectId: string | null;
  taskId: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" size="sm" className="gap-2" onClick={() => setOpen(true)}>
        <Puzzle className="size-4" />
        <span className="sr-only md:not-sr-only">{label}</span>
      </Button>
      <ProjectToolsDrawer
        open={open}
        onOpenChange={setOpen}
        projectId={projectId}
        taskId={taskId}
        toolsHref={buildAgentToolsPath({ projectId, taskId })}
        label={label}
      />
    </>
  );
}
