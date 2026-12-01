import { describe, expect, test } from "bun:test";
import { hasConfirmedNoEditableProjects, resolveComposerPlaceholder } from "../new-chat-placeholder";

const base = {
  mobileComposer: false,
  composerFocused: false,
  voiceBusy: false,
  noEditableProjects: false,
  createProjectDisabled: false,
  talent: false,
  rotatingExample: "Design a landing page",
};

describe("resolveComposerPlaceholder", () => {
  test("desktop shows the rotating example when idle", () => {
    expect(resolveComposerPlaceholder(base)).toBe("Design a landing page");
  });

  test("desktop keeps the rotating example on focus (no regression)", () => {
    expect(resolveComposerPlaceholder({ ...base, composerFocused: true })).toBe("Design a landing page");
  });

  test("mobile clears the placeholder on focus", () => {
    expect(resolveComposerPlaceholder({ ...base, mobileComposer: true, composerFocused: true })).toBe("");
  });

  test("mobile shows the static prompt when idle", () => {
    expect(resolveComposerPlaceholder({ ...base, mobileComposer: true })).toBe("Write to Agent…");
  });

  test("Human mode asks for the task for a person, on desktop and mobile", () => {
    expect(resolveComposerPlaceholder({ ...base, talent: true })).toBe("Describe the task for your human…");
    expect(resolveComposerPlaceholder({ ...base, talent: true, mobileComposer: true })).toBe(
      "Describe the task for your human…",
    );
  });

  test("clears the placeholder while recording on either surface", () => {
    expect(resolveComposerPlaceholder({ ...base, voiceBusy: true })).toBe("");
    expect(resolveComposerPlaceholder({ ...base, mobileComposer: true, voiceBusy: true })).toBe("");
  });

  test("prompts to create a project when there are no editable projects", () => {
    expect(resolveComposerPlaceholder({ ...base, noEditableProjects: true })).toBe(
      "Create a project to start your first chat",
    );
  });

  test("says why there is no way in when creating a project is not allowed", () => {
    expect(resolveComposerPlaceholder({ ...base, noEditableProjects: true, createProjectDisabled: true })).toBe(
      "You need a project to start. Ask your team owner for one, or for a plan.",
    );
  });

  test("points an owner at Plans & pricing instead of at a team owner", () => {
    expect(
      resolveComposerPlaceholder({ ...base, noEditableProjects: true, createProjectDisabled: true, isOwner: true }),
    ).toBe("You need a project to start. Open Plans & pricing to add a plan.");
  });

  test("keeps the usual placeholder when there are editable projects, even if creating is not allowed", () => {
    expect(resolveComposerPlaceholder({ ...base, createProjectDisabled: true })).toBe("Design a landing page");
  });
});

describe("hasConfirmedNoEditableProjects", () => {
  test("keeps the composer enabled before the first project fetch completes", () => {
    expect(
      hasConfirmedNoEditableProjects({
        editableProjectCount: 0,
        projectsLoading: false,
        projectsFetched: false,
      }),
    ).toBe(false);
  });

  test("disables the composer only after a completed fetch confirms no editable projects", () => {
    expect(
      hasConfirmedNoEditableProjects({
        editableProjectCount: 0,
        projectsLoading: false,
        projectsFetched: true,
      }),
    ).toBe(true);
  });
});
