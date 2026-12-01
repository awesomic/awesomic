import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { ViewerComposerNotice } from "../ViewerComposerNotice";

describe("ViewerComposerNotice", () => {
  test("tells a viewer why the composer is off and how to get edit access", () => {
    const html = renderToString(<ViewerComposerNotice />);
    expect(html).toContain('role="status"');
    expect(html).toContain("You&#x27;re a viewer in this project");
    expect(html).toContain("Ask the project owner for edit access to chat with the agent.");
  });
});
