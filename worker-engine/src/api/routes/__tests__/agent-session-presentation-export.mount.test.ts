import { expect, test } from "bun:test";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

test("mounts the authenticated V2 presentation export POST", () => {
  const handler = () => new Response();
  const entries = buildServerRouteEntries({ v2AgentPresentationExportHandler: handler }).filter(Boolean);
  expect(entries).toContainEqual({
    id: "agent.presentation-export",
    method: "POST",
    path: "/agent/sessions/:sessionId(uuid)/presentation-export",
    access: "auth",
    handler,
  });
});
