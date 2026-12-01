import { expect, test } from "bun:test";
import { withChatV1Flag } from "./chat-v1-route-gate.ts";

const req = new Request("https://example.test/chats");
const ctx = { teamId: "team" } as never;
test("flag-off and missing team never invoke chat handlers", async () => {
  let calls = 0;
  const db = { query: async () => ({ rows: [{ feature_flags: { chat_v1: false } }] }) } as never;
  const handler = withChatV1Flag(db, async () => {
    calls++;
    return new Response("ok");
  });
  await expect(handler(req, ctx)).rejects.toMatchObject({ statusCode: 404 });
  await expect(handler(req, { teamId: null } as never)).rejects.toMatchObject({ statusCode: 404 });
  expect(calls).toBe(0);
});
test("flag gate resolves resource team before invoking the handler", async () => {
  const seen: unknown[] = [];
  const db = {
    query: async (_sql: string, args: unknown[]) => {
      seen.push(args);
      return { rows: [{ feature_flags: { chat_v1: true } }] };
    },
  } as never;
  const handler = withChatV1Flag(
    db,
    async () => new Response("ok"),
    async () => "resource-team",
  );
  expect((await handler(req, ctx)).status).toBe(200);
  expect(seen).toEqual([["resource-team"]]);
});
