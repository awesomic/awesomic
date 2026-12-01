import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { connectScopeOptions, ScopeSplitButton } from "../ScopeSplitButton";

describe("ScopeSplitButton", () => {
  test("uses Add as the default just-me action", () => {
    const html = renderToString(<ScopeSplitButton onAdd={() => {}} onScope={() => {}} />);
    expect(html).toContain(">Add<");
    expect(html).toContain('aria-label="More ways to add"');
  });

  test("keeps unavailable team and project choices visible with plain reasons", () => {
    const options = connectScopeOptions({
      allowTeam: false,
      teamReason: "Only team admins can add for the whole team",
      allowProject: false,
      projectReason: "You can't edit any projects",
    });
    expect(options).toEqual([
      { label: "Just me", disabled: false, reason: null },
      { label: "Whole team", disabled: true, reason: "Only team admins can add for the whole team" },
      { label: "A project…", disabled: true, reason: "You can't edit any projects" },
    ]);
  });
});
