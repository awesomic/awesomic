/**
 * The host-runtime marker ("Runs on <host>"): a host turn gets the icon and its
 * tooltip; a cloud sandbox, a project server, or no recorded runtime gets none.
 */

import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "@/components/ui";
import { CLOUD_RUNNER_BACKEND_KIND } from "../../../api/agent-session";
import type { TaskConversationItem } from "../../../api/task-conversation";
import { instanceUiDefaults } from "../../../lib/instance-ui-defaults";
import { HostRuntimeIcon, latestTurnRuntime } from "../HostRuntimeMarker";
import { RuntimeProvenanceLine } from "../RuntimeProvenanceLine";

function render(runtime: "host" | "vercel" | "digitalocean" | typeof CLOUD_RUNNER_BACKEND_KIND | null): string {
  return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(HostRuntimeIcon, { runtime })));
}

function lifecycle(
  runtimeBackend?: "host" | "vercel" | "digitalocean" | typeof CLOUD_RUNNER_BACKEND_KIND,
): TaskConversationItem {
  return {
    type: "lifecycle",
    id: crypto.randomUUID(),
    status: "done",
    ...(runtimeBackend ? { runtimeBackend } : {}),
  } as never;
}

describe("HostRuntimeMarker", () => {
  it("shows the icon with the tooltip label only for a host turn", () => {
    const host = render("host");
    expect(host).toContain('data-testid="host-runtime-marker"');
    expect(host).toContain(`aria-label="Runs on ${instanceUiDefaults.hostRuntimeName}"`);
    expect(host).toContain("lucide-monitor");
    for (const runtime of ["vercel", "digitalocean", CLOUD_RUNNER_BACKEND_KIND, null] as const)
      expect(render(runtime)).toBe("");
  });

  it("follows the chat's latest recorded turn", () => {
    expect(latestTurnRuntime(undefined)).toBeNull();
    expect(latestTurnRuntime([lifecycle()])).toBeNull();
    expect(latestTurnRuntime([lifecycle("vercel"), lifecycle("host"), lifecycle()])).toBe("host");
    expect(latestTurnRuntime([lifecycle("host"), lifecycle("vercel")])).toBe("vercel");
  });


  it("the transcript line says where a host turn ran, with the same icon", () => {
    const line = renderToStaticMarkup(createElement(RuntimeProvenanceLine, { runtime: "host" }));
    expect(line).toContain(`Ran on ${instanceUiDefaults.hostRuntimeName}`);
    expect(line).toContain("lucide-monitor");
    expect(renderToStaticMarkup(createElement(RuntimeProvenanceLine, { runtime: "vercel" }))).not.toContain(
      "lucide-monitor",
    );
  });
});
