import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { ChatParticipant } from "../../../api/types";
import { RailAvatarStack, type RailParticipant, toRailParticipants } from "../rail-avatars";

function participant(overrides: Partial<ChatParticipant> & { userId: string }): ChatParticipant {
  return {
    userId: overrides.userId,
    name: overrides.name ?? null,
    email: overrides.email ?? `${overrides.userId}@example.test`,
    avatarUrl: overrides.avatarUrl ?? null,
  };
}

function rail(overrides: Partial<RailParticipant> & { id: string }): RailParticipant {
  return {
    id: overrides.id,
    name: overrides.name ?? overrides.id,
    avatarUrl: overrides.avatarUrl ?? "",
  };
}

describe("toRailParticipants", () => {
  test("maps userId to id and prefers name over email", () => {
    const [mapped] = toRailParticipants([
      participant({ userId: "user-1", name: "Alice", email: "alice@example.test" }),
    ]);
    expect(mapped).toEqual({ id: "user-1", name: "Alice", avatarUrl: "" });
  });

  test("falls back to email when name is null", () => {
    const [mapped] = toRailParticipants([participant({ userId: "user-2", name: null, email: "bob@example.test" })]);
    expect(mapped?.name).toBe("bob@example.test");
  });

  test("coerces a null avatarUrl to an empty string", () => {
    const [mapped] = toRailParticipants([participant({ userId: "user-3", avatarUrl: null })]);
    expect(mapped?.avatarUrl).toBe("");
  });
});

describe("RailAvatarStack", () => {
  // renderToString separates static text from interpolated values with an HTML
  // comment marker (`+<!-- -->2`); strip those before asserting on visible text.
  const render = (participants: RailParticipant[]) =>
    renderToString(<RailAvatarStack participants={participants} />).replace(/<!-- -->/g, "");

  test("renders nothing for a solo chat", () => {
    expect(render([])).toBe("");
  });

  test("renders initials in the fallback when there is no avatar image", () => {
    const html = render([rail({ id: "user-1", name: "Alice" })]);
    expect(html).toContain('data-slot="avatar-fallback"');
    expect(html).toContain(">A<");
  });

  test("shows at most two faces and a +N count for three or more participants", () => {
    const html = render([
      rail({ id: "user-1", name: "Alice" }),
      rail({ id: "user-2", name: "Bob" }),
      rail({ id: "user-3", name: "Carol" }),
      rail({ id: "user-4", name: "Dave" }),
    ]);
    expect(html.match(/data-slot="avatar"/g) ?? []).toHaveLength(2);
    expect(html).toContain('data-slot="avatar-group-count"');
    expect(html).toContain("+2");
  });
});
