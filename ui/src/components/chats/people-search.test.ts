import { describe, expect, test } from "bun:test";
import { chatPersonLabel, filterChatPeople } from "./people-search";

const people = [
  { id: "1", name: "Ana Kovalenko", email: "ana@acme.test", jobTitle: "Product designer" },
  { id: "2", name: "Roman Šuster", email: "roman@acme.test", jobTitle: "Engineer" },
  { id: "3", name: null, email: "nick@acme.test", jobTitle: null },
];

describe("filterChatPeople", () => {
  test("an empty or blank query keeps everyone in order", () => {
    expect(filterChatPeople(people, "").map((p) => p.id)).toEqual(["1", "2", "3"]);
    expect(filterChatPeople(people, "   ").map((p) => p.id)).toEqual(["1", "2", "3"]);
  });

  test("matches name, email and job title, case- and accent-insensitively", () => {
    expect(filterChatPeople(people, "ANA").map((p) => p.id)).toEqual(["1"]);
    expect(filterChatPeople(people, "suster").map((p) => p.id)).toEqual(["2"]);
    expect(filterChatPeople(people, "nick@").map((p) => p.id)).toEqual(["3"]);
    expect(filterChatPeople(people, "designer").map((p) => p.id)).toEqual(["1"]);
  });

  test("every word must match somewhere", () => {
    expect(filterChatPeople(people, "ana designer").map((p) => p.id)).toEqual(["1"]);
    expect(filterChatPeople(people, "ana engineer")).toEqual([]);
  });
});

describe("chatPersonLabel", () => {
  test("falls back from name to email to a placeholder", () => {
    expect(chatPersonLabel({ name: " Ana ", email: "a@x.test" })).toBe("Ana");
    expect(chatPersonLabel({ name: null, email: "a@x.test" })).toBe("a@x.test");
    expect(chatPersonLabel({ name: "", email: undefined })).toBe("Teammate");
  });
});
