import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NewTaskStarterChips } from "../new-task-starter-chips";
import { AGENT_STARTERS } from "../new-task-suggestions";

const noop = () => {};

describe("NewTaskStarterChips", () => {
  test("on /new the picked chip reads as pressed and the rest as not pressed", () => {
    const html = renderToStaticMarkup(
      <NewTaskStarterChips
        items={AGENT_STARTERS}
        collapsible={false}
        selectedStarterId={AGENT_STARTERS[0]?.id ?? null}
        onPick={noop}
      />,
    );
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(AGENT_STARTERS.length - 1);
    expect(html).not.toContain("bg-background");
  });

  test("a one-shot list on a plain page is solid buttons, not toggles", () => {
    const html = renderToStaticMarkup(
      <NewTaskStarterChips items={AGENT_STARTERS} collapsible={false} surface="page" onPick={noop} />,
    );
    expect(html).not.toContain("aria-pressed");
    expect(html.match(/border-border! bg-background! backdrop-blur-none!/g)).toHaveLength(AGENT_STARTERS.length);
  });
});
