import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { TooltipProvider } from "@/components/ui";
import { ComposerResponsibilitySlot } from "../composer-responsibility-slot";
import type { ComposerTalentMode } from "../use-composer-talent-mode";

const talentMode = (
  responsibility: ComposerTalentMode["responsibility"],
  overrides: Partial<ComposerTalentMode> = {},
): ComposerTalentMode => ({
  responsibility,
  talentAvailable: true,
  assigneePickerAvailable: true,
  talentSwitchLocked: false,
  changeResponsibility: () => {},
  talents: [],
  preferredTalentId: null,
  setPreferredTalentId: () => {},
  handleTalentSendError: () => false,
  talentSendReady: () => true,
  ...overrides,
});

function render(mode: ComposerTalentMode, showSwitch = true, creatingBusy = false) {
  return renderToString(
    <TooltipProvider>
      <ComposerResponsibilitySlot
        talentMode={mode}
        showSwitch={showSwitch}
        projectSelector={<span data-slot-probe="project" />}
        agentControl={<span data-slot-probe="agent" />}
        submitting={false}
        creatingBusy={creatingBusy}
      />
    </TooltipProvider>,
  );
}

describe("ComposerResponsibilitySlot", () => {
  test("renders the switch, then the project, then the Agent control in Agent mode", () => {
    const html = render(talentMode("agent"));
    const order = ['aria-label="Choose who is responsible"', 'data-slot-probe="project"', 'data-slot-probe="agent"'];
    const positions = order.map((marker) => html.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(html).not.toContain('aria-label="Assign to: Vetted expert"');
  });

  test("swaps the Agent control for the talent picker in Human mode", () => {
    const html = render(talentMode("human"));
    expect(html).toContain('aria-label="Assign to: Vetted expert"');
    expect(html).not.toContain('data-slot-probe="agent"');
    // Creating a project locks the picker but not the switch, as before the extraction.
    const busy = render(talentMode("human"), true, true);
    expect(busy).toMatch(/<button[^>]*disabled=""[^>]*aria-label="Assign to: Vetted expert"/);
    expect(busy).not.toMatch(/disabled=""[^>]*aria-label="Human"/);
  });

  // A team without a talent plan starts on nothing picked, so the closed picker asks for a teammate.
  test("passes the no-plan pick state to the picker", () => {
    const html = render(
      talentMode("human", {
        expertPicked: false,
        talentPlanMissing: true,
        teammates: [{ id: "u2", name: "Ada Lovelace", avatarUrl: null }],
        pickTeammate: () => {},
      }),
    );
    expect(html).toContain('aria-label="Assign to: Pick a teammate"');
  });

  // The slot follows the hook's one rule, not Talent alone: a solo team with Talent off still gets a picker.
  test("shows the picker whenever the hook says someone can be picked", () => {
    const solo = render(
      talentMode("human", {
        talentAvailable: false,
        assigneePickerAvailable: true,
        expertPicked: false,
        teammates: [{ id: "u1", name: "Customer", avatarUrl: null, isViewer: true }],
        pickTeammate: () => {},
      }),
    );
    expect(solo).toContain('aria-label="Assign to:');
    const nobody = render(talentMode("human", { talentAvailable: false, assigneePickerAvailable: false }));
    expect(nobody).not.toContain('aria-label="Assign to:');
  });

  test("hides the switch when it is not offered", () => {
    const html = render(talentMode("agent"), false);
    expect(html).not.toContain('aria-label="Choose who is responsible"');
    expect(html).toContain('data-slot-probe="project"');
  });
});
