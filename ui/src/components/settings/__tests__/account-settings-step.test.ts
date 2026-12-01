import { describe, expect, it } from "bun:test";
import {
  type AccountSettingsView,
  isPushedFrom,
  parentView,
  sectionParamForView,
  viewForSectionParam,
} from "../account-settings-step";

describe("settings section URL mapping", () => {
  it("gives each level below the account root its own section value", () => {
    expect(sectionParamForView("account")).toBeNull();
    expect(sectionParamForView("memory")).toBe("memory");
    expect(sectionParamForView("import")).toBe("import-memory");
    expect(sectionParamForView("delete")).toBe("delete-account");
  });

  it("reads a section value back to its level", () => {
    expect(viewForSectionParam("memory")).toBe("memory");
    expect(viewForSectionParam("import-memory")).toBe("import");
    expect(viewForSectionParam("delete-account")).toBe("delete");
  });

  it("treats an absent or unknown section as the account root", () => {
    expect(viewForSectionParam(null)).toBe("account");
    expect(viewForSectionParam(undefined)).toBe("account");
    expect(viewForSectionParam("")).toBe("account");
    expect(viewForSectionParam("nonsense")).toBe("account");
    // A stray "account" value is not a section, so it is not round-tripped out.
    expect(viewForSectionParam("account")).toBe("account");
  });

  it("round-trips every non-account level through the URL", () => {
    for (const view of ["memory", "import", "delete"] as AccountSettingsView[]) {
      const section = sectionParamForView(view);
      expect(section).not.toBeNull();
      expect(viewForSectionParam(section)).toBe(view);
    }
  });
});

describe("settings level history", () => {
  it("names the level each step's Back returns to", () => {
    expect(parentView("account")).toBeNull();
    expect(parentView("memory")).toBe("account");
    expect(parentView("import")).toBe("memory");
    expect(parentView("delete")).toBe("account");
  });

  it("pops only an entry a forward step pushed from that exact level", () => {
    expect(isPushedFrom({ accountStepParent: "account" }, "account")).toBe(true);
    expect(isPushedFrom({ accountStepParent: "memory" }, "account")).toBe(false);
    expect(isPushedFrom(null, "account")).toBe(false);
    expect(isPushedFrom(undefined, "memory")).toBe(false);
    expect(isPushedFrom("account", "account")).toBe(false);
  });
});
