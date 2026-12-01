/**
 * The runtime line is the only surface that tells a designer where their turn
 * actually ran, so its two honesty properties need proof rather than a comment:
 * a known runtime gets plain-language copy, and an unknown one renders as
 * itself instead of being dropped or guessed at.
 */

import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RUNTIME_BACKEND_KINDS } from "../../../api/agent-session";
import { RuntimeProvenanceLine } from "../RuntimeProvenanceLine";

function render(runtime: string): string {
  return renderToStaticMarkup(createElement(RuntimeProvenanceLine, { runtime: runtime as never }));
}

describe("RuntimeProvenanceLine", () => {
  it("gives every runtime in the closed vocabulary plain-language copy", () => {
    for (const runtime of RUNTIME_BACKEND_KINDS) {
      const html = render(runtime);
      expect({ runtime, tagged: html.includes(`data-runtime-backend="${runtime}"`) }).toEqual({
        runtime,
        tagged: true,
      });
      // No value may render its own enum identifier to a user.
      expect({ runtime, leaksIdentifier: html.includes(`>${runtime}<`) }).toEqual({
        runtime,
        leaksIdentifier: false,
      });
    }
  });

  it("names the isolated sandbox and the project's own machine differently", () => {
    // The whole reason provenance uses RuntimeBackendKind and not the
    // contract's two-valued RuntimeKind: a throwaway microVM and a user's own
    // droplet are not the same fact.
    expect(render("vercel")).not.toBe(render("digitalocean"));
    expect(render("vercel")).toContain("isolated");
    expect(render("digitalocean")).toContain("own machine");
  });

  it("renders an unknown runtime as itself rather than guessing", () => {
    // The PR body claims this; nothing proved it. A raw token cannot mislead,
    // a confident wrong name can.
    const html = render("some_future_runtime");
    expect(html).toContain("some_future_runtime");
    expect(html).toContain('data-runtime-backend="some_future_runtime"');
  });

  it("is a neutral status, not an alert", () => {
    expect(render("host")).toContain('role="status"');
  });
});
