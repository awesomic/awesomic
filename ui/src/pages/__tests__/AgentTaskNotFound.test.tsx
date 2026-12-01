import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { AgentTaskNotFound } from "../AgentTaskNotFound";

function render(props: { embedded?: boolean } = {}) {
  return renderToString(
    <MemoryRouter>
      <AgentTaskNotFound {...props} />
    </MemoryRouter>,
  );
}

describe("AgentTaskNotFound", () => {
  test("renders a confirmed-absent heading, explanatory copy, and a way back", () => {
    const html = render();

    expect(html).toContain("Chat not found");
    expect(html).toContain("no longer have access to it");
    expect(html).toContain('href="/projects"');
  });

  test("renders in both standalone and embedded (inbox split) layouts", () => {
    expect(render({ embedded: false })).toContain("h-app-screen");
    expect(render({ embedded: true })).not.toContain("h-app-screen");
  });
});
