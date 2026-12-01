import { describe, expect, test } from "bun:test";
import { exploreTalentReturnTo, findTaskTypeBySlug, readExploreTalentIntent } from "../explore-talent-intent";

const read = (query: string) => readExploreTalentIntent(new URLSearchParams(query));

describe("readExploreTalentIntent", () => {
  test("a plain Explore visit stays on Agent with nothing picked", () => {
    expect(read("")).toEqual({ human: false, talentId: null, taskTypeSlug: null });
  });

  test("responsibility=human opens Human, as it did before", () => {
    expect(read("responsibility=human")).toEqual({ human: true, talentId: null, taskTypeSlug: null });
  });

  test("a Match Now link opens Human with its talent and task type", () => {
    expect(read("task_type=mobile-app&preferred_talent=jordan.p&talentId=4821&mkt_vid=abc")).toEqual({
      human: true,
      talentId: "4821",
      taskTypeSlug: "mobile-app",
    });
  });

  test("a task type alone opens Human with Best match", () => {
    expect(read("task_type=website-app")).toEqual({ human: true, talentId: null, taskTypeSlug: "website-app" });
  });

  test("talentId keeps working", () => {
    expect(read("responsibility=human&talentId=7")).toEqual({ human: true, talentId: "7", taskTypeSlug: null });
  });

  test("preferred_talent is ignored, username or number", () => {
    expect(read("preferred_talent=ada-lovelace")).toEqual({ human: false, talentId: null, taskTypeSlug: null });
    expect(read("preferred_talent=9")).toEqual({ human: false, talentId: null, taskTypeSlug: null });
  });

  test("malformed values are ignored, never thrown", () => {
    expect(read("task_type=Mobile%20App&talentId=0")).toEqual({
      human: false,
      talentId: null,
      taskTypeSlug: null,
    });
    expect(read(`task_type=${"a".repeat(65)}`).taskTypeSlug).toBeNull();
    expect(read("talentId=12345678901234567890123").talentId).toBeNull();
    expect(read("task_type=--").taskTypeSlug).toBeNull();
  });
});

describe("exploreTalentReturnTo", () => {
  test("carries only the valid Match Now values back to Explore", () => {
    expect(
      exploreTalentReturnTo(
        new URLSearchParams("task_type=mobile-app&preferred_talent=jordan.p&talentId=4821&mkt_vid=x"),
      ),
    ).toBe("/explore?task_type=mobile-app&preferred_talent=jordan.p&talentId=4821");
    expect(exploreTalentReturnTo(new URLSearchParams("task_type=mobile-app&preferred_talent=a%20b&talentId=x"))).toBe(
      "/explore?task_type=mobile-app",
    );
  });

  test("null when the link names neither", () => {
    expect(exploreTalentReturnTo(new URLSearchParams("responsibility=human&prompt=hi"))).toBeNull();
    expect(exploreTalentReturnTo(new URLSearchParams("task_type=Bad Slug"))).toBeNull();
  });
});

describe("findTaskTypeBySlug", () => {
  const catalog = [
    { id: "11", slug: "website-app", title: "Website" },
    { id: "12", slug: null, title: "Other" },
    { id: "13", slug: "mobile-app", title: "Mobile app" },
  ];

  test("finds the catalog type the slug names", () => {
    expect(findTaskTypeBySlug(catalog, "mobile-app")?.id).toBe("13");
  });

  test("an unknown slug, or none, finds nothing", () => {
    expect(findTaskTypeBySlug(catalog, "print")).toBeNull();
    expect(findTaskTypeBySlug(catalog, null)).toBeNull();
  });
});
