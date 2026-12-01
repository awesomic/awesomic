import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { listMentionCandidates } from "./mention-candidates.ts";
import {
  CHAT_PINS_LIMIT,
  deleteChatMessage,
  editChatMessage,
  listChatMessages,
  listChatPins,
  loadChatForPerson,
  REPLY_EXCERPT_LENGTH,
  sendChatMessage,
  setChatMessagePin,
} from "./messages.ts";
import { listChatPeople } from "./people.ts";
import { getChatSeen } from "./seen.ts";

const available = await isDbReachable();
describe.skipIf(!available)("people messages, Seen and mention candidates", () => {
  let pool: PgPool;
  const fixtures: { team: string; project: string; users: string[]; chats: string[] }[] = [];
  beforeAll(async () => {
    pool = await getTestPool();
  });
  afterEach(async () => {
    for (const f of fixtures.splice(0)) {
      await pool.query("DELETE FROM tasks WHERE id=ANY($1::uuid[])", [f.chats]);
      await pool.query("DELETE FROM projects WHERE id=$1", [f.project]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [f.users]);
      await pool.query("DELETE FROM teams WHERE id=$1", [f.team]);
    }
  });
  async function fixture() {
    const f = {
      team: randomUUID(),
      project: randomUUID(),
      users: [randomUUID(), randomUUID(), randomUUID()] as [string, string, string],
      chats: [randomUUID(), randomUUID(), randomUUID()] as [string, string, string],
    };
    fixtures.push(f);
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Messages',$1::text)", [f.team]);
    for (const [i, id] of f.users.entries()) {
      await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,$3,$4)", [
        id,
        `${id}@test.local`,
        i === 0 ? "Owner" : i === 1 ? "Peer" : "Outsider",
        f.team,
      ]);
      await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,$3)", [
        f.team,
        id,
        i === 0 ? "owner" : "member",
      ]);
    }
    await pool.query(
      "INSERT INTO projects(id,team_id,name,slug,created_by) VALUES($1::uuid,$2,'Messages',$1::text,$3)",
      [f.project, f.team, f.users[0]],
    );
    for (const id of f.chats.slice(0, 2)) {
      await pool.query(
        "INSERT INTO tasks(id,team_id,project_id,kind,title,created_by) VALUES($1,$2,$3,'group_chat','Messages',$4)",
        [id, f.team, f.project, f.users[0]],
      );
      for (const [i, uid] of f.users.slice(0, 2).entries())
        await pool.query("INSERT INTO task_members(task_id,user_id,role) VALUES($1,$2,$3)", [
          id,
          uid,
          i === 0 ? "owner" : "member",
        ]);
    }
    await pool.query("INSERT INTO tasks(id,team_id,kind,dm_key,created_by) VALUES($1,$2,'dm',$3,$4)", [
      f.chats[2],
      f.team,
      f.users.slice(0, 2).sort().join(":"),
      f.users[0],
    ]);
    for (const uid of f.users.slice(0, 2))
      await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [f.chats[2], uid]);
    const ctx = (i: number) =>
      ({
        userId: f.users[i],
        userRole: "user",
        teamId: f.team,
        teamRole: i === 0 ? "owner" : "member",
        name: i === 0 ? "Owner" : "Peer",
        email: "fixture@test.local",
        sessionToken: "fixture",
        teamName: "Messages",
      }) as AuthContext;
    return { ...f, ctx, group: f.chats[0], other: f.chats[1], dm: f.chats[2] };
  }
  test("atomic send rechecks membership and DM connection after preflight", async () => {
    for (const kind of ["group", "dm"] as const) {
      const f = await fixture(),
        id = randomUUID();
      let revoked = false;
      const racingPool = new Proxy(pool, {
        get(target, key) {
          if (key === "connect")
            return async () => {
              const db = await target.connect();
              return new Proxy(db, {
                get(client, property) {
                  if (property === "query")
                    return async (sql: unknown, ...args: unknown[]) => {
                      if (!revoked && typeof sql === "string" && sql.includes("INSERT INTO chat_messages")) {
                        revoked = true;
                        if (kind === "group")
                          await client.query("UPDATE task_members SET left_at=now() WHERE task_id=$1 AND user_id=$2", [
                            f.group,
                            f.users[0],
                          ]);
                        else
                          await client.query("DELETE FROM memberships WHERE team_id=$1 AND user_id=$2", [
                            f.team,
                            f.users[1],
                          ]);
                      }
                      return (client.query as (...values: unknown[]) => unknown).call(client, sql, ...args);
                    };
                  const value = Reflect.get(client, property, client);
                  return typeof value === "function" ? value.bind(client) : value;
                },
              });
            };
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PgPool;
      await expect(
        sendChatMessage(racingPool, f.ctx(0), f[kind], { id, body: "Revoked before insert" }),
      ).rejects.toMatchObject({ code: kind === "group" ? "NOT_A_MEMBER" : "NOT_CONNECTED", statusCode: 403 });
      expect(revoked).toBe(true);
      expect((await pool.query("SELECT id FROM chat_messages WHERE id=$1", [id])).rows).toHaveLength(0);
      expect(
        (
          await pool.query("SELECT task_id FROM chat_read_receipts WHERE task_id=$1 AND user_id=$2", [
            f[kind],
            f.users[0],
          ])
        ).rows,
      ).toHaveLength(0);
    }
  });
  test("send commits message and own receipt before side effects; retry has no repeated effects", async () => {
    const f = await fixture(),
      id = randomUUID();
    let effects = 0;
    const first = await sendChatMessage(
      pool,
      f.ctx(0),
      f.group,
      { id, body: "Hello", mentioned_user_ids: [f.users[1]] },
      {
        onMessage: async ({ message }) => {
          effects++;
          const persisted = await pool.query(
            "SELECT m.id,r.last_read_activity_at>=m.created_at AS read FROM chat_messages m JOIN chat_read_receipts r ON r.task_id=m.task_id AND r.user_id=m.author_user_id WHERE m.id=$1",
            [message.id],
          );
          expect(persisted.rows[0]?.read).toBe(true);
        },
      },
    );
    expect(first.created).toBe(true);
    expect(first.message.mentions).toEqual([{ user_id: f.users[1], name: "Peer" }]);
    const replay = await sendChatMessage(
      pool,
      f.ctx(0),
      f.group,
      { id, body: "Retry changed body" },
      {
        onMessage: () => {
          effects++;
        },
      },
    );
    expect(replay.created).toBe(false);
    expect(replay.message.body).toBe("Hello");
    expect(effects).toBe(1);
    await expect(sendChatMessage(pool, f.ctx(1), f.group, { id, body: "Steal" })).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(sendChatMessage(pool, f.ctx(0), f.other, { id, body: "Other chat" })).rejects.toMatchObject({
      statusCode: 409,
    });
  });
  test("concurrent retries insert once and deliver one after-commit effect", async () => {
    const f = await fixture(),
      id = randomUUID();
    let effects = 0;
    const results = await Promise.all(
      [0, 1].map(() =>
        sendChatMessage(
          pool,
          f.ctx(0),
          f.group,
          { id, body: "Concurrent" },
          {
            onMessage: () => {
              effects++;
            },
          },
        ),
      ),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(effects).toBe(1);
  });
  test("invalid/removed mentions are 422 and removed senders cannot write", async () => {
    const f = await fixture(),
      id = randomUUID();
    await expect(
      sendChatMessage(pool, f.ctx(0), f.group, { id, body: "No", mentioned_user_ids: [f.users[2]] }),
    ).rejects.toMatchObject({ statusCode: 422, code: "INVALID_MENTION" });
    expect((await pool.query("SELECT id FROM chat_messages WHERE id=$1", [id])).rowCount).toBe(0);
    await pool.query("UPDATE task_members SET left_at=NOW() WHERE task_id=$1 AND user_id=$2", [f.group, f.users[1]]);
    await expect(
      sendChatMessage(pool, f.ctx(0), f.group, { id: randomUUID(), body: "No", mentioned_user_ids: [f.users[1]] }),
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(sendChatMessage(pool, f.ctx(1), f.group, { id: randomUUID(), body: "No" })).rejects.toMatchObject({
      statusCode: 403,
      code: "NOT_A_MEMBER",
    });
  });
  test("receipt failure rolls the send back and does not publish", async () => {
    const f = await fixture(),
      id = randomUUID();
    let effects = 0;
    const broken = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: (sql: string, args?: unknown[]) => {
            if (sql.includes("INSERT INTO chat_read_receipts")) throw new Error("receipt unavailable");
            return client.query(sql, args);
          },
          release: () => client.release(),
        };
      },
    } as unknown as PgPool;
    await expect(
      sendChatMessage(
        broken,
        f.ctx(0),
        f.group,
        { id, body: "Atomic" },
        {
          onMessage: () => {
            effects++;
          },
        },
      ),
    ).rejects.toThrow("receipt unavailable");
    expect((await pool.query("SELECT id FROM chat_messages WHERE id=$1", [id])).rowCount).toBe(0);
    expect(effects).toBe(0);
  });
  test("only authors edit and authors/group owners delete, retaining the tombstone", async () => {
    const f = await fixture(),
      id = randomUUID();
    await sendChatMessage(pool, f.ctx(1), f.group, { id, body: "Original" });
    await expect(editChatMessage(pool, f.ctx(0), f.group, id, "Owner edit")).rejects.toMatchObject({ statusCode: 404 });
    expect((await editChatMessage(pool, f.ctx(1), f.group, id, "Edited")).body).toBe("Edited");
    await deleteChatMessage(pool, f.ctx(0), f.group, id);
    const row = (await listChatMessages(pool, f.ctx(1), f.group)).messages.find((m) => m.id === id);
    expect(row?.deleted).toBe(true);
    expect(row?.body).toBe("");
    await expect(editChatMessage(pool, f.ctx(1), f.group, id, "Resurrect")).rejects.toMatchObject({ statusCode: 404 });
  });
  test("a quote collapses whitespace before it cuts, and stays within the excerpt length", async () => {
    const f = await fixture(),
      blank = randomUUID(),
      long = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.group, { id: blank, body: `${"\n".repeat(2500)}Hello   there` });
    await sendChatMessage(pool, f.ctx(0), f.group, { id: long, body: `\n\t${"x".repeat(REPLY_EXCERPT_LENGTH + 1)}` });
    const quote = async (target: string) =>
      (
        await sendChatMessage(pool, f.ctx(1), f.group, {
          id: randomUUID(),
          body: "ok",
          reply_to_message_id: target,
        })
      ).message.reply_to?.excerpt ?? "";
    expect(await quote(blank)).toBe("Hello there");
    const cut = await quote(long);
    expect([...cut].length).toBe(REPLY_EXCERPT_LENGTH);
    expect(cut.endsWith("…")).toBe(true);
  });
  test("any member pins and unpins; the first pinner and time stay on a repeat pin", async () => {
    for (const chat of ["group", "dm"] as const) {
      const f = await fixture(),
        first = randomUUID(),
        second = randomUUID();
      await sendChatMessage(pool, f.ctx(0), f[chat], { id: first, body: "First" });
      await sendChatMessage(pool, f.ctx(0), f[chat], { id: second, body: "Second" });
      // The peer pins the owner's message: pinning is not limited to the author.
      const pinned = await setChatMessagePin(pool, f.ctx(1), f[chat], first, true);
      expect(pinned.pin).toMatchObject({ by_user_id: f.users[1], by_name: "Peer" });
      const repeat = await setChatMessagePin(pool, f.ctx(0), f[chat], first, true);
      expect(repeat.pin).toEqual(pinned.pin);
      // The previous release's UI reads only `pinned`, so it is sent beside `pin` during the rollout.
      expect(pinned.pinned).toEqual({ at: pinned.pin?.at ?? "", by_id: f.users[1], by_name: "Peer" });
      // For one release the previous release's metadata pin is kept in step with the columns.
      const legacy = async (id: string) =>
        (
          await pool.query<{ pinned?: unknown }>("SELECT metadata->'pinned' AS pinned FROM chat_messages WHERE id=$1", [
            id,
          ])
        ).rows[0]?.pinned ?? null;
      expect(await legacy(first)).toEqual({ by: f.users[1], at: pinned.pin?.at });
      await setChatMessagePin(pool, f.ctx(0), f[chat], second, true);
      expect(await listChatPins(pool, f.ctx(1), f[chat])).toMatchObject({ complete: true });
      expect((await listChatPins(pool, f.ctx(1), f[chat])).messages.map((m) => m.id)).toEqual([second, first]);
      const listed = (await listChatMessages(pool, f.ctx(0), f[chat])).messages;
      expect(listed.find((m) => m.id === first)?.pin?.by_name).toBe("Peer");
      expect(listed.find((m) => m.id === first)?.pinned).toEqual(pinned.pinned);
      expect(listed.find((m) => m.id === second)?.pinned).toMatchObject({ by_id: f.users[0], by_name: "Owner" });
      const unpinned = await setChatMessagePin(pool, f.ctx(0), f[chat], first, false);
      expect(unpinned.pin).toBeUndefined();
      expect(unpinned.pinned).toBeUndefined();
      expect(await legacy(first)).toBeNull();
      await deleteChatMessage(pool, f.ctx(0), f[chat], second);
      expect(await legacy(second)).toBeNull();
      const gone = (await listChatMessages(pool, f.ctx(0), f[chat])).messages.find((m) => m.id === second);
      expect(gone?.pin).toBeUndefined();
      expect(gone?.pinned).toBeUndefined();
      // Unpinning twice is a no-op, not an error.
      expect((await setChatMessagePin(pool, f.ctx(0), f[chat], first, false)).pin).toBeUndefined();
      expect((await listChatPins(pool, f.ctx(0), f[chat])).messages).toEqual([]);
    }
  });
  test("pins and unpins written by the previous release show in this release", async () => {
    const f = await fixture(),
      kept = randomUUID(),
      dropped = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.group, { id: kept, body: "Kept" });
    await sendChatMessage(pool, f.ctx(0), f.group, { id: dropped, body: "Dropped" });
    await setChatMessagePin(pool, f.ctx(0), f.group, dropped, true);
    // The previous release's own pin and unpin statements (metadata only), e.g. after a rollback.
    await pool.query(
      `UPDATE chat_messages SET metadata=metadata||jsonb_build_object('pinned',jsonb_build_object('by',$2::text,'at',to_char(NOW() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))) WHERE id=$1 AND kind='message' AND deleted_at IS NULL AND NOT (metadata ? 'pinned')`,
      [kept, f.users[1]],
    );
    await pool.query("UPDATE chat_messages SET metadata=metadata-'pinned' WHERE id=$1 AND kind='message'", [dropped]);
    const listed = await listChatPins(pool, f.ctx(0), f.group);
    expect(listed.messages.map((m) => m.id)).toEqual([kept]);
    expect(listed.messages[0]?.pin).toMatchObject({ by_user_id: f.users[1], by_name: "Peer" });
    expect((await setChatMessagePin(pool, f.ctx(0), f.group, kept, false)).pin).toBeUndefined();
  });
  test("the pinned list stops at its limit and says it is not complete", async () => {
    const f = await fixture();
    const ids = Array.from({ length: CHAT_PINS_LIMIT + 1 }, () => randomUUID());
    await pool.query(
      `INSERT INTO chat_messages(id,task_id,author_user_id,body,pinned_at,pinned_by)
       SELECT id,$2,$3,'Pinned',now()-(n||' seconds')::interval,$3 FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id,n)`,
      [ids, f.group, f.users[0]],
    );
    const listed = await listChatPins(pool, f.ctx(1), f.group);
    expect(listed.complete).toBe(false);
    expect(listed.messages.map((m) => m.id)).toEqual(ids.slice(0, CHAT_PINS_LIMIT));
  });
  test("pins stay inside the chat: outsiders, other chats, system rows and deleted messages are refused", async () => {
    const f = await fixture(),
      id = randomUUID(),
      elsewhere = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.group, { id, body: "Pin me" });
    await sendChatMessage(pool, f.ctx(0), f.other, { id: elsewhere, body: "Other chat" });
    await setChatMessagePin(pool, f.ctx(0), f.group, id, true);
    // A non-member can neither pin, unpin, nor read the chat's pins.
    for (const pinned of [true, false])
      await expect(setChatMessagePin(pool, f.ctx(2), f.group, id, pinned)).rejects.toMatchObject({ statusCode: 403 });
    await expect(listChatPins(pool, f.ctx(2), f.group)).rejects.toMatchObject({ statusCode: 403 });
    // A message id from another chat is not found through this one.
    await expect(setChatMessagePin(pool, f.ctx(0), f.group, elsewhere, true)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect((await listChatPins(pool, f.ctx(0), f.other)).messages).toHaveLength(0);
    const system = (
      await pool.query<{ id: string }>(
        "INSERT INTO chat_messages(task_id,kind,metadata) VALUES($1,'system',$2) RETURNING id",
        [f.group, JSON.stringify({ event: "created", by: f.users[0] })],
      )
    ).rows[0]?.id as string;
    await expect(setChatMessagePin(pool, f.ctx(0), f.group, system, true)).rejects.toMatchObject({ statusCode: 404 });
    await expect(setChatMessagePin(pool, f.ctx(0), f.group, "nope", true)).rejects.toMatchObject({ statusCode: 400 });
    // A member who left can no longer pin.
    await pool.query("UPDATE task_members SET left_at=now() WHERE task_id=$1 AND user_id=$2", [f.group, f.users[1]]);
    await expect(setChatMessagePin(pool, f.ctx(1), f.group, id, false)).rejects.toMatchObject({ statusCode: 403 });
    // Access lost between the preflight and the UPDATE still refuses the pin.
    let revoked = false;
    const racingPool = new Proxy(pool, {
      get(target, key) {
        if (key === "query")
          return async (sql: unknown, ...args: unknown[]) => {
            if (!revoked && typeof sql === "string" && sql.includes("pinned_at=CASE")) {
              revoked = true;
              await target.query("UPDATE task_members SET left_at=now() WHERE task_id=$1 AND user_id=$2", [
                f.group,
                f.users[0],
              ]);
            }
            return (target.query as (...values: unknown[]) => unknown).call(target, sql, ...args);
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;
    await expect(setChatMessagePin(racingPool, f.ctx(0), f.group, id, false)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(revoked).toBe(true);
    await pool.query("UPDATE task_members SET left_at=NULL WHERE task_id=$1 AND user_id=$2", [f.group, f.users[0]]);
    expect((await listChatPins(pool, f.ctx(0), f.group)).messages.map((m) => m.id)).toContain(id);
    // Deleting a pinned message unpins it, and a deleted message cannot be pinned again.
    await deleteChatMessage(pool, f.ctx(0), f.group, id);
    expect((await listChatPins(pool, f.ctx(0), f.group)).messages).toHaveLength(0);
    const row = (
      await pool.query<{ pinned_at: Date | null; pinned_by: string | null }>(
        "SELECT pinned_at,pinned_by FROM chat_messages WHERE id=$1",
        [id],
      )
    ).rows[0];
    expect(row).toEqual({ pinned_at: null, pinned_by: null });
    await expect(setChatMessagePin(pool, f.ctx(0), f.group, id, true)).rejects.toMatchObject({ statusCode: 404 });
  });
  test("a reply whose original is deleted after the preflight is refused, not stored", async () => {
    const f = await fixture(),
      original = randomUUID(),
      reply = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.group, { id: original, body: "Original" });
    let deleted = false;
    const racingPool = new Proxy(pool, {
      get(target, key) {
        if (key === "connect")
          return async () => {
            const db = await target.connect();
            return new Proxy(db, {
              get(client, property) {
                if (property === "query")
                  return async (sql: unknown, ...args: unknown[]) => {
                    if (!deleted && typeof sql === "string" && sql.includes("inserted AS (")) {
                      deleted = true;
                      await client.query("UPDATE chat_messages SET deleted_at=now() WHERE id=$1", [original]);
                    }
                    return (client.query as (...values: unknown[]) => unknown).call(client, sql, ...args);
                  };
                const value = Reflect.get(client, property, client);
                return typeof value === "function" ? value.bind(client) : value;
              },
            });
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as PgPool;
    await expect(
      sendChatMessage(racingPool, f.ctx(1), f.group, { id: reply, body: "Late", reply_to_message_id: original }),
    ).rejects.toMatchObject({ code: "INVALID_REPLY", statusCode: 422 });
    expect(deleted).toBe(true);
    expect((await pool.query("SELECT id FROM chat_messages WHERE id=$1", [reply])).rows).toHaveLength(0);
  });
  test("replies quote a live message of the same chat; others are 422", async () => {
    const f = await fixture(),
      original = randomUUID(),
      reply = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.group, { id: original, body: `Ship it\n\n${"long ".repeat(60)}` });
    const sent = await sendChatMessage(pool, f.ctx(1), f.group, {
      id: reply,
      body: "Agreed",
      reply_to_message_id: original,
    });
    expect(sent.message.reply_to).toMatchObject({ id: original, author_name: "Owner", deleted: false });
    expect(sent.message.reply_to?.excerpt.startsWith("Ship it long long")).toBe(true);
    expect([...(sent.message.reply_to?.excerpt ?? "")].length).toBeLessThanOrEqual(REPLY_EXCERPT_LENGTH);
    expect(sent.message.reply_to?.excerpt.endsWith("…")).toBe(true);
    const listed = (await listChatMessages(pool, f.ctx(0), f.group)).messages.find((m) => m.id === reply);
    expect(listed?.reply_to).toEqual(sent.message.reply_to);
    // An edit to the original reaches the quote with its time, so a client can tell the newer copy.
    const edited = await editChatMessage(pool, f.ctx(0), f.group, original, "Ship it Monday");
    const requoted = (await listChatMessages(pool, f.ctx(0), f.group)).messages.find((m) => m.id === reply);
    expect(requoted?.reply_to).toMatchObject({ excerpt: "Ship it Monday", edited_at: edited.edited_at });
    // Same id + same target is an idempotent replay; another target is a conflict.
    expect(
      (await sendChatMessage(pool, f.ctx(1), f.group, { id: reply, body: "Agreed", reply_to_message_id: original }))
        .created,
    ).toBe(false);
    await expect(
      sendChatMessage(pool, f.ctx(1), f.group, { id: reply, body: "Agreed", reply_to_message_id: randomUUID() }),
    ).rejects.toMatchObject({ statusCode: 409 });

    const elsewhere = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.other, { id: elsewhere, body: "Other chat" });
    for (const target of [elsewhere, randomUUID()])
      await expect(
        sendChatMessage(pool, f.ctx(1), f.group, { id: randomUUID(), body: "x", reply_to_message_id: target }),
      ).rejects.toMatchObject({ statusCode: 422, code: "INVALID_REPLY" });
    const system = (
      await pool.query<{ id: string }>(
        "INSERT INTO chat_messages(task_id,kind,metadata) VALUES($1,'system',$2) RETURNING id",
        [f.group, JSON.stringify({ event: "created", by: f.users[0] })],
      )
    ).rows[0]?.id;
    await expect(
      sendChatMessage(pool, f.ctx(1), f.group, { id: randomUUID(), body: "x", reply_to_message_id: system }),
    ).rejects.toMatchObject({ statusCode: 422 });
    for (const bad of ["nope", 7])
      await expect(
        sendChatMessage(pool, f.ctx(1), f.group, { id: randomUUID(), body: "x", reply_to_message_id: bad }),
      ).rejects.toMatchObject({ statusCode: 400 });
    const self = randomUUID();
    await expect(
      sendChatMessage(pool, f.ctx(1), f.group, { id: self, body: "x", reply_to_message_id: self }),
    ).rejects.toMatchObject({ statusCode: 400 });
    // A non-member can neither reply nor read the quote.
    await expect(
      sendChatMessage(pool, f.ctx(2), f.group, { id: randomUUID(), body: "x", reply_to_message_id: original }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(listChatMessages(pool, f.ctx(2), f.group)).rejects.toMatchObject({ statusCode: 403 });

    // Deleting the original keeps the reply, quoting nothing of the removed text.
    await deleteChatMessage(pool, f.ctx(0), f.group, original);
    const after = (await listChatMessages(pool, f.ctx(1), f.group)).messages.find((m) => m.id === reply);
    expect(after?.reply_to).toMatchObject({ id: original, excerpt: "", deleted: true });
    await expect(
      sendChatMessage(pool, f.ctx(1), f.group, { id: randomUUID(), body: "x", reply_to_message_id: original }),
    ).rejects.toMatchObject({ statusCode: 422 });
    // A deleted reply drops its quote with the rest of its content.
    await deleteChatMessage(pool, f.ctx(1), f.group, reply);
    expect((await listChatMessages(pool, f.ctx(1), f.group)).messages.find((m) => m.id === reply)?.reply_to).toBe(
      undefined,
    );
  });
  test("DM replies stay inside the DM", async () => {
    const f = await fixture(),
      original = randomUUID();
    await sendChatMessage(pool, f.ctx(0), f.dm, { id: original, body: "Hi" });
    const sent = await sendChatMessage(pool, f.ctx(1), f.dm, {
      id: randomUUID(),
      body: "Hey",
      reply_to_message_id: original,
    });
    expect(sent.message.reply_to).toEqual({
      id: original,
      author_name: "Owner",
      excerpt: "Hi",
      deleted: false,
      edited_at: null,
    });
    await expect(
      sendChatMessage(pool, f.ctx(1), f.group, { id: randomUUID(), body: "x", reply_to_message_id: original }),
    ).rejects.toMatchObject({ statusCode: 422 });
  });
  test("cursor pages contain every people/system message exactly once", async () => {
    const f = await fixture();
    for (let i = 0; i < 5; i++) await sendChatMessage(pool, f.ctx(0), f.group, { id: randomUUID(), body: `Page ${i}` });
    const ids: string[] = [];
    let before: string | undefined;
    do {
      const page = await listChatMessages(pool, f.ctx(0), f.group, { limit: 2, before });
      ids.push(...page.messages.map((m) => m.id));
      before = page.next_cursor ?? undefined;
    } while (before);
    const expected = (
      await pool.query("SELECT id FROM chat_messages WHERE task_id=$1 ORDER BY created_at DESC,id DESC", [f.group])
    ).rows.map((row) => row.id);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(ids.length);
  });
  test("DM Seen compares peer receipt to my latest message, not later peer activity", async () => {
    const f = await fixture();
    const sent = await sendChatMessage(pool, f.ctx(0), f.dm, { id: randomUUID(), body: "Mine" });
    expect(await getChatSeen(pool, f.ctx(0), f.dm, await loadChatForPerson(pool, f.ctx(0), f.dm))).toBeNull();
    await pool.query(
      "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,$3,GREATEST(clock_timestamp(),$3::timestamptz))",
      [f.users[1], f.dm, sent.message.created_at],
    );
    expect(await getChatSeen(pool, f.ctx(0), f.dm, await loadChatForPerson(pool, f.ctx(0), f.dm))).toEqual({
      message_id: sent.message.id,
      user_ids: [f.users[1]],
    });
    await sendChatMessage(pool, f.ctx(1), f.dm, { id: randomUUID(), body: "Peer reply" });
    expect((await getChatSeen(pool, f.ctx(0), f.dm, await loadChatForPerson(pool, f.ctx(0), f.dm)))?.message_id).toBe(
      sent.message.id,
    );
  });
  test("groups hide Seen at twenty active members", async () => {
    const f = await fixture();
    const sent = await sendChatMessage(pool, f.ctx(0), f.group, { id: randomUUID(), body: "Mine" });
    await pool.query(
      "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,$3,GREATEST(clock_timestamp(),$3::timestamptz))",
      [f.users[1], f.group, sent.message.created_at],
    );
    expect(
      (await getChatSeen(pool, f.ctx(0), f.group, await loadChatForPerson(pool, f.ctx(0), f.group)))?.user_ids,
    ).toEqual([f.users[1]]);
    for (let i = 0; i < 18; i++) {
      const id = randomUUID();
      f.users.push(id);
      await pool.query("INSERT INTO users(id,email,name) VALUES($1,$2,'Extra')", [id, `${id}@test.local`]);
      await pool.query("INSERT INTO task_members(task_id,user_id) VALUES($1,$2)", [f.group, id]);
    }
    expect(await getChatSeen(pool, f.ctx(0), f.group, await loadChatForPerson(pool, f.ctx(0), f.group))).toBeNull();
  });
  test("thread sends use parent membership and do not bump group activity", async () => {
    const f = await fixture();
    const root = await sendChatMessage(pool, f.ctx(0), f.group, { id: randomUUID(), body: "Root" });
    const thread = randomUUID();
    f.chats.push(thread);
    await pool.query(
      "INSERT INTO tasks(id,kind,team_id,project_id,created_by,parent_task_id,root_message_id,title) VALUES($1,'thread',$2,$3,$4,$5,$6,'Thread')",
      [thread, f.team, f.project, f.users[0], f.group, root.message.id],
    );
    const before = (await pool.query("SELECT last_activity_at FROM tasks WHERE id=$1", [f.group])).rows[0]
      .last_activity_at;
    await pool.query(
      "INSERT INTO chat_run_summaries(task_id,agent_provider,agent_model,status,pending_question_ids,turn_author_id,steps,rev) VALUES($1,'claude','opus','needs_input',$2,$3,41,7)",
      [thread, [randomUUID()], f.users[1]],
    );
    const ownerRoot = (await listChatMessages(pool, f.ctx(0), f.group)).messages.find((m) => m.id === root.message.id);
    const peerRoot = (await listChatMessages(pool, f.ctx(1), f.group)).messages.find((m) => m.id === root.message.id);
    expect(ownerRoot?.thread?.run).toMatchObject({ status: "needs_input", steps: 41, rev: 7, for_you: true });
    expect(peerRoot?.thread?.run?.for_you).toBe(true);
    const reply = await sendChatMessage(pool, f.ctx(1), thread, {
      id: randomUUID(),
      body: "Thread reply",
      mentioned_user_ids: [f.users[0]],
    });
    expect(reply.message.chat_id).toBe(thread);
    const after = (await pool.query("SELECT last_activity_at FROM tasks WHERE id=$1", [f.group])).rows[0]
      .last_activity_at;
    expect(after).toEqual(before);
    expect(
      (await listChatMessages(pool, f.ctx(0), f.group)).messages.find((message) => message.id === root.message.id)
        ?.thread?.id,
    ).toBe(thread);
  });
  test("DM history remains readable after team removal but sends are NOT_CONNECTED", async () => {
    const f = await fixture();
    const sent = await sendChatMessage(pool, f.ctx(0), f.dm, { id: randomUUID(), body: "Before removal" });
    await pool.query("DELETE FROM memberships WHERE team_id=$1 AND user_id=$2", [f.team, f.users[1]]);
    expect(
      (await listChatMessages(pool, f.ctx(1), f.dm)).messages.some((message) => message.id === sent.message.id),
    ).toBe(true);
    await expect(
      sendChatMessage(pool, f.ctx(1), f.dm, { id: randomUUID(), body: "After removal" }),
    ).rejects.toMatchObject({ statusCode: 403, code: "NOT_CONNECTED" });
    await expect(editChatMessage(pool, f.ctx(0), f.dm, sent.message.id, "Changed after removal")).rejects.toMatchObject(
      { statusCode: 403, code: "NOT_CONNECTED" },
    );
  });
  test("agent mention candidates respect the actual team's model allowlist", async () => {
    const f = await fixture();
    const agents = (await listMentionCandidates(pool, f.ctx(0), f.group)).filter(
      (candidate) => candidate.kind === "agent",
    );
    const selected = agents[0];
    if (!selected) throw new Error("Missing model catalog");
    await pool.query("UPDATE teams SET allowed_agent_models=$2::text[] WHERE id=$1", [f.team, [selected.model]]);
    const filtered = (await listMentionCandidates(pool, f.ctx(0), f.group)).filter(
      (candidate) => candidate.kind === "agent",
    );
    expect(filtered.find((candidate) => candidate.model === selected.model)?.allowed).toBe(true);
    expect(
      filtered
        .filter((candidate) => candidate.model !== selected.model)
        .every((candidate) => !candidate.allowed && candidate.reason === "AGENT_NOT_ALLOWED"),
    ).toBe(true);
  });
  test("mention candidates exclude self and outsiders; viewers see disabled agents", async () => {
    const f = await fixture();
    const candidates = await listMentionCandidates(pool, f.ctx(0), f.group);
    expect(candidates.filter((c) => c.kind === "person").map((c) => c.id)).toEqual([f.users[1]]);
    await pool.query("INSERT INTO project_collaborators(project_id,user_id,role) VALUES($1,$2,'viewer')", [
      f.project,
      f.users[1],
    ]);
    const agents = (await listMentionCandidates(pool, f.ctx(1), f.group)).filter((c) => c.kind === "agent");
    expect(agents.length).toBeGreaterThan(0);
    expect(agents.every((c) => !c.allowed && c.reason === "VIEW_ONLY")).toBe(true);
    expect((await listMentionCandidates(pool, f.ctx(0), f.dm)).every((c) => c.kind === "person")).toBe(true);
  });
  test("people lists, mention candidates and mention validation have constant query budgets", async () => {
    const f = await fixture();
    const ids = Array.from({ length: 20 }, () => randomUUID());
    f.users.push(...ids);
    await pool.query(
      "INSERT INTO users(id,email,name,team_id)SELECT id,id::text||'@test.local','Many members',$2 FROM unnest($1::uuid[]) AS id",
      [ids, f.team],
    );
    await pool.query(
      "INSERT INTO memberships(team_id,user_id,role)SELECT $2,id,'member' FROM unnest($1::uuid[]) AS id",
      [ids, f.team],
    );
    await pool.query("INSERT INTO task_members(task_id,user_id)SELECT $2,id FROM unnest($1::uuid[]) AS id", [
      ids,
      f.group,
    ]);
    async function budget<T>(name: string, run: () => Promise<T>, limit: number): Promise<T> {
      const calls = spyOn(pg.Client.prototype, "query");
      try {
        const value = await run();
        console.log(JSON.stringify({ scenario: name, queries: calls.mock.calls.length, cap: limit }));
        expect(calls.mock.calls.length).toBeLessThanOrEqual(limit);
        return value;
      } finally {
        calls.mockRestore();
      }
    }
    // The address book lists everyone else in the team.
    const people = await budget("chat_people_22", () => listChatPeople(pool, f.ctx(0)), 4);
    expect(people.length).toBe(22);
    const candidates = await budget("mention_candidates_22", () => listMentionCandidates(pool, f.ctx(0), f.group), 10);
    expect(candidates.filter((c) => c.kind === "person").length).toBe(21);
    const sent = await budget(
      "send_20_mentions",
      () => sendChatMessage(pool, f.ctx(0), f.group, { id: randomUUID(), body: "Hello all", mentioned_user_ids: ids }),
      6,
    );
    expect(sent.message.mentions.length).toBe(20);
  });
});
