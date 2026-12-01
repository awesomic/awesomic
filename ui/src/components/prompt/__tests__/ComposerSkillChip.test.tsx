import { describe, expect, mock, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import type { Skill } from "../../../api/skills";

import * as __uiActual from "../../ui";

mock.module("@/components/ui", () => ({
  ...__uiActual,
  Popover: ({ children }: { children?: ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children?: ReactNode; asChild?: boolean }) => <>{children}</>,
  PopoverContent: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-testid="skill-popup" className={className}>
      {children}
    </div>
  ),
  PopoverHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

const { ComposerSkillChip } = await import("../ComposerSkillChip");
type SkillTextPreview = import("../ComposerSkillChip").SkillTextPreview;

function skillStub(overrides: Partial<Skill> = {}): Skill {
  return {
    id: "skill-brand",
    slug: "brand-consistency",
    name: "Brand consistency",
    description: "Keep brand language honest.",
    longDescription: "Do not paraphrase this as skill text.",
    ownerTeamId: null,
    visibility: "team",
    category: "Brand Kit",
    tags: [],
    sourceKind: "system",
    sourceUrl: null,
    scopeLabel: "Team",
    verified: true,
    likesCount: 0,
    installsCount: 1,
    runsCount: 0,
    activeUsersCount: 0,
    installed: true,
    likedByMe: false,
    createdBy: null,
    status: "active",
    validationStatus: "system",
    riskLevel: "low",
    sourceCommitSha: null,
    files: [],
    createdAt: "2026-08-20T00:00:00Z",
    updatedAt: "2026-08-20T00:00:00Z",
    latestVersionLabel: "v2",
    ...overrides,
  };
}

function renderChip(preview: SkillTextPreview | undefined, skill: Skill = skillStub()): string {
  return renderToString(
    <ComposerSkillChip
      skill={skill}
      preview={preview}
      open
      onOpenChange={() => {}}
      onRemove={() => {}}
      onLoadPreview={() => {}}
    />,
  );
}

describe("ComposerSkillChip", () => {
  test("labels the chip as selected, not loaded", () => {
    const html = renderChip({ loading: false, error: null, path: "SKILL.md", text: "# Brand" });
    expect(html).toContain("Selected skill Brand consistency. Not loaded until this message is sent.");
    expect(html).not.toContain("loaded skill");
    expect(html).toContain('aria-label="Remove Brand consistency"');
  });

  test("shows scope, version, and exact SKILL.md body", () => {
    const html = renderChip({
      loading: false,
      error: null,
      path: "SKILL.md",
      text: "# Brand consistency\n\nRead design.md first.",
    });
    expect(html).toContain("Team");
    expect(html).toContain("v2");
    expect(html).toContain("SKILL.md");
    expect(html).toContain("# Brand consistency");
    expect(html).toContain("Read design.md first.");
    expect(html).not.toContain("NOTES.md");
  });

  test("shows Version unknown when the wire label is missing", () => {
    const html = renderChip(
      { loading: false, error: null, path: "SKILL.md", text: "# Brand" },
      skillStub({ latestVersionLabel: null }),
    );
    expect(html).toContain("Version unknown");
    expect(html).not.toContain(">v1<");
  });

  test("shows the missing SKILL.md error instead of a sibling file", () => {
    const html = renderChip({
      loading: false,
      error: "This saved skill has no SKILL.md.",
      path: null,
      text: null,
    });
    expect(html).toContain("This saved skill has no SKILL.md.");
    expect(html).not.toContain("helper notes");
  });

  test("never renders longDescription in the popup", () => {
    const html = renderChip({ loading: false, error: null, path: "SKILL.md", text: "# Brand" });
    expect(html).toContain("Keep brand language honest.");
    expect(html).not.toContain("Do not paraphrase this as skill text.");
  });

  test("clamps popup width on mobile", () => {
    const html = renderChip({ loading: false, error: null, path: "SKILL.md", text: "# Brand" });
    expect(html).toContain("max-w-[calc(100vw-2rem)]");
    expect(html).toContain("w-80");
    expect(html).toContain("sm:w-96");
  });
});
