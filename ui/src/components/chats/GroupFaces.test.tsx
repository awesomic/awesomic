import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GroupFaces } from "./GroupFaces";

const face = (id: string, name: string) => ({ id, name, avatarUrl: null });
const people = [face("a", "Ada Lovelace"), face("b", "Bo Berg"), face("c", "Cy Cole")];
const html = (count: number, memberCount: number, agents: string[] = []) =>
  renderToStaticMarkup(<GroupFaces faces={people.slice(0, count)} memberCount={memberCount} agents={agents} />);
// A face, a logo and the count are each one avatar frame.
const circles = (markup: string) => markup.split('data-slot="avatar"').length - 1;

test("up to three other members show as that many faces, with no count", () => {
  for (const others of [1, 2, 3]) {
    const markup = html(others, others + 1);
    expect(circles(markup)).toBe(others);
    expect(markup).not.toContain("+");
  }
});

test("more than three others show two faces and a grey circle with how many more there are", () => {
  expect(circles(html(3, 5))).toBe(3);
  expect(html(3, 5)).toContain("+2");
  expect(html(3, 6)).toContain("+3");
  expect(html(3, 13)).toContain("9+");
});

test("a group with an agent and up to two people shows the logo first, then every person", () => {
  for (const others of [1, 2]) {
    const markup = html(others, others + 1, ["claude"]);
    expect(circles(markup)).toBe(others + 1);
    expect(markup).not.toContain("+");
    // The first circle is the agent's logo, the ones after it are the people.
    const [, first, second] = markup.split('data-slot="avatar"');
    expect(first).toContain("<svg");
    expect(second).not.toContain("<svg");
  }
});

test("a group with an agent and more people shows the logo, one face, then how many more", () => {
  const markup = html(3, 4, ["claude"]);
  expect(circles(markup)).toBe(3);
  expect(markup).toContain("+2");
  expect(html(3, 11, ["claude"])).toContain("+9");
  expect(html(3, 40, ["claude"])).toContain("9+");
});

test("two agents take two logos and leave one circle", () => {
  expect(circles(html(1, 2, ["claude", "codex"]))).toBe(3);
  const crowded = html(3, 11, ["claude", "codex"]);
  expect(circles(crowded)).toBe(3);
  expect(crowded).toContain("9+");
});

test("the mark is as wide as its circles, so every row keeps the same gap to its name", () => {
  expect(html(2, 3)).not.toContain("w-9");
  expect(html(2, 3)).not.toContain("w-12");
  expect(html(2, 3)).toContain("w-fit");
});
