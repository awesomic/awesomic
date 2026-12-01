import { describe, expect, test } from "bun:test";
import { dmPeerIds, SIDEBAR_PEOPLE_LIMIT, selectPeopleMatches } from "./people-search-matches";

const person = (id: string, name: string, extra: { email?: string; jobTitle?: string } = {}) => ({
  id,
  name,
  email: extra.email ?? null,
  jobTitle: extra.jobTitle ?? null,
});

const team = [
  person("roman", "Roman Kovalenko", { email: "roman@acme.io", jobTitle: "CEO" }),
  person("olena", "Olena Shevchenko", { jobTitle: "Designer" }),
  person("romana", "Romana Ivanyk"),
];

describe("selectPeopleMatches", () => {
  test("an empty or blank query lists nobody", () => {
    expect(selectPeopleMatches(team, "")).toEqual([]);
    expect(selectPeopleMatches(team, "   ")).toEqual([]);
  });

  test("matches name, email or job title and keeps the address book's order", () => {
    expect(selectPeopleMatches(team, "rom").map((p) => p.id)).toEqual(["roman", "romana"]);
    expect(selectPeopleMatches(team, "acme.io").map((p) => p.id)).toEqual(["roman"]);
    expect(selectPeopleMatches(team, "designer").map((p) => p.id)).toEqual(["olena"]);
  });

  test("leaves out people already listed elsewhere in the results", () => {
    expect(selectPeopleMatches(team, "rom", { excludeIds: ["roman"] }).map((p) => p.id)).toEqual(["romana"]);
  });

  test("lists at most the limit", () => {
    const many = Array.from({ length: SIDEBAR_PEOPLE_LIMIT + 3 }, (_, i) => person(`p${i}`, `Ann ${i}`));
    expect(selectPeopleMatches(many, "ann").map((p) => p.id)).toEqual(
      many.slice(0, SIDEBAR_PEOPLE_LIMIT).map((p) => p.id),
    );
  });

  test("a query nobody matches lists nobody", () => {
    expect(selectPeopleMatches(team, "zed")).toEqual([]);
  });
});

describe("dmPeerIds", () => {
  test("names the other person of each direct message and nothing else", () => {
    expect(
      dmPeerIds([
        { kind: "dm", peer: { id: "roman", name: "Roman", avatarUrl: null } },
        { kind: "group_chat" },
        { kind: "dm" },
        { kind: "thread" },
      ]),
    ).toEqual(["roman"]);
  });
});
