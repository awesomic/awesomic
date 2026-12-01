import { describe, expect, it } from "bun:test";
import { resolveFreeMemberNoProject } from "../use-free-member-no-project";

const base = { free: true, isOwner: false, checkBilling: true, noEditableProjects: true };

describe("resolveFreeMemberNoProject", () => {
  it("shows the notice and disables creating for a Free member with no editable project", () => {
    expect(resolveFreeMemberNoProject(base)).toEqual({
      freeMember: true,
      placeholder: { createProjectDisabled: true, isOwner: false },
      showNotice: true,
    });
  });

  it("passes the owner flag through to the placeholder", () => {
    expect(resolveFreeMemberNoProject({ ...base, isOwner: true }).placeholder.isOwner).toBe(true);
  });

  it("shows no notice when the person has an editable project", () => {
    const r = resolveFreeMemberNoProject({ ...base, noEditableProjects: false });
    expect(r.showNotice).toBe(false);
    expect(r.freeMember).toBe(true);
  });

  it("is not a Free member for a paid plan or when billing is not checked", () => {
    for (const input of [
      { ...base, free: false },
      { ...base, checkBilling: false },
    ]) {
      const r = resolveFreeMemberNoProject(input);
      expect(r).toMatchObject({ freeMember: false, showNotice: false });
      expect(r.placeholder.createProjectDisabled).toBe(false);
    }
  });
});
