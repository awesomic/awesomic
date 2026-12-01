import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { ConnectedItem } from "@/api/connected";
import { ConnectedList } from "../ConnectedList";
import { ConnectedRow } from "../ConnectedRow";

const item = (overrides: Partial<ConnectedItem>): ConnectedItem => ({
  kind: "skill",
  id: "binding-1",
  ref: "research",
  name: "Research",
  logoUrl: null,
  scopeType: "user",
  scopeId: "user-1",
  owner: { id: "user-1", displayName: "Sam" },
  mine: true,
  status: "connected",
  manage: { kind: "skill_binding", id: "research" },
  ...overrides,
});

describe("ConnectedList", () => {
  test("explains each settings scope", () => {
    expect(renderToString(<ConnectedList scope="user" />)).toContain("Apps and skills only you use");
    expect(renderToString(<ConnectedList scope="team" scopeId="team-1" />)).toContain("Everyone on the team can use");
    expect(renderToString(<ConnectedList scope="project" scopeId="project-1" />)).toContain(
      "Anyone in this project can use",
    );
  });

  test("marks inherited rows and explains MCP history", () => {
    const inherited = renderToString(
      <ConnectedRow
        item={item({ kind: "skill", scopeType: "team", mine: false, name: "Team research", manage: null })}
      />,
    );
    const mcp = renderToString(<ConnectedRow item={item({ kind: "mcp", name: "Figma" })} />);
    expect(inherited).toContain("From team");
    expect(inherited).not.toContain("Manage Team research");
    expect(inherited).toContain("Managed in team settings");
    expect(mcp).toContain("History is available for sign-in apps");
  });

  test("shows the manage menu only when the server supplies a management target", () => {
    const managed = renderToString(<ConnectedRow item={item({})} onChangeScope={() => {}} onRemove={() => {}} />);
    const readOnly = renderToString(
      <ConnectedRow item={item({ manage: null })} onChangeScope={() => {}} onRemove={() => {}} />,
    );
    expect(managed).toContain('aria-label="Manage Research"');
    expect(readOnly).not.toContain('aria-label="Manage Research"');
  });
});
