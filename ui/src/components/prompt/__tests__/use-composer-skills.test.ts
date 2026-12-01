import { describe, expect, test } from "bun:test";
import type { Skill } from "../../../api/skills";
import { remapSelectedSkillInsertAt, type SelectedPromptSkill } from "../use-composer-skills";

const skill = { id: "skill-brand", slug: "brand", name: "Brand" } as Skill;

describe("remapSelectedSkillInsertAt", () => {
  test("keeps the same selection when a keystroke moves no skill", () => {
    const none: SelectedPromptSkill[] = [];
    expect(remapSelectedSkillInsertAt(none, "hello", "hello!")).toBe(none);

    const before: SelectedPromptSkill[] = [{ skill, insertAt: 2 }];
    expect(remapSelectedSkillInsertAt(before, "hi there", "hi there!")).toBe(before);
  });

  test("shifts a skill placed after the edit and returns a new selection", () => {
    const before: SelectedPromptSkill[] = [{ skill, insertAt: 5 }];
    const after = remapSelectedSkillInsertAt(before, "hello world", "oh hello world");

    expect(after).not.toBe(before);
    expect(after).toEqual([{ skill, insertAt: 8 }]);
  });
});
