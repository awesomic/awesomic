import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MobileProjectsHeader } from "../MobileProjectsHeader";

const noop = () => {};

function render(query: string) {
  return renderToStaticMarkup(
    <MobileProjectsHeader
      filter="all"
      onFilterChange={noop}
      view="card"
      onViewChange={noop}
      query={query}
      onQueryChange={noop}
      summary="2 projects"
      newProjectDisabledReason={undefined}
      onCreate={noop}
    />,
  );
}

describe("MobileProjectsHeader", () => {
  test("the title comes first, then the search field with the view toggle button after it", () => {
    const html = render("");
    expect(html.indexOf("Projects</h1>")).toBeGreaterThan(-1);
    expect(html.indexOf("Projects</h1>")).toBeLessThan(html.indexOf('aria-label="Search projects"'));
    expect(html.indexOf('aria-label="Search projects"')).toBeLessThan(html.indexOf('aria-label="Switch to list view"'));
    expect(html).not.toContain('aria-label="View mode"');
  });

  test("the field shows the query it is given", () => {
    expect(render("atlas")).toContain('value="atlas"');
  });
});
