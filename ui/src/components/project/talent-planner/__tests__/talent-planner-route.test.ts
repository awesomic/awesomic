import { describe, expect, test } from "bun:test";
import { talentPlannerRouteAction } from "../talent-planner-route";

describe("talentPlannerRouteAction", () => {
  test("Send opens the Planner page as its own entry", () => {
    expect(talentPlannerRouteAction({ plannerOn: true, addressOn: false, opened: false, openElsewhere: false })).toBe(
      "open",
    );
  });

  test("the open page and its address agree: nothing to do", () => {
    expect(
      talentPlannerRouteAction({ plannerOn: true, addressOn: true, opened: true, openElsewhere: false }),
    ).toBeNull();
  });

  test("Back leaves the page's entry: the Planner ends and the composer keeps the request", () => {
    expect(talentPlannerRouteAction({ plannerOn: true, addressOn: false, opened: true, openElsewhere: false })).toBe(
      "cancel",
    );
  });

  test("a reload or pasted link has no Planner behind the address: back to the composer", () => {
    expect(talentPlannerRouteAction({ plannerOn: false, addressOn: true, opened: false, openElsewhere: false })).toBe(
      "strip",
    );
  });

  test("another composer's open Planner keeps its mark", () => {
    expect(
      talentPlannerRouteAction({ plannerOn: false, addressOn: true, opened: false, openElsewhere: true }),
    ).toBeNull();
  });

  test("a Planner that ended on its own leaves the address to the navigation that follows", () => {
    expect(
      talentPlannerRouteAction({ plannerOn: false, addressOn: true, opened: true, openElsewhere: false }),
    ).toBeNull();
    expect(
      talentPlannerRouteAction({ plannerOn: false, addressOn: false, opened: false, openElsewhere: false }),
    ).toBeNull();
  });
});
