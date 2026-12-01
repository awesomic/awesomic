import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TeammateAccessHint } from "../teammate-access-hint";

type HintMode = Parameters<typeof TeammateAccessHint>[0]["talentMode"];

function render(mode: Partial<HintMode>): string {
  const talentMode: HintMode = {
    teammate: null,
    rosterStatus: "ready",
    retryRoster: () => {},
    addTeammateToProject: false,
    teammateBlockedReason: null,
    ...mode,
  };
  return renderToStaticMarkup(<TeammateAccessHint talentMode={talentMode} projectName="Brewmont" />);
}

describe("TeammateAccessHint", () => {
  test("a failed roster read offers Retry even before anyone is picked", () => {
    const html = render({ rosterStatus: "error" });
    expect(html).toContain("Couldn&#x27;t check access to Brewmont.");
    expect(html).toContain("Retry");
  });

  test("says nothing with no project or no pick on a ready roster", () => {
    expect(render({ rosterStatus: "none" })).toBe("");
    expect(render({ rosterStatus: "ready" })).toBe("");
  });
});
