import { describe, expect, test } from "bun:test";
import type { RunAgentWaitRef } from "@/agent/capabilities/run-agent-tool.ts";
import {
  createRunAgentWaitEventIds,
  parseRunAgentWaitEventId,
  runAgentWaitResumeRequest,
} from "../run-agent-wait-resume.ts";

const WAIT = { requestId: 7, agentId: "0d93460b-9ba9-426c-b6d2-7c6565c5fb6c", progressToken: 7 };
const EVENT = { jsonrpc: "2.0" as const, method: "notifications/progress" };

function idWith(body: unknown, sent = 1): string {
  return `rw1.${Buffer.from(JSON.stringify(body)).toString("base64url")}.${sent}`;
}

/** The ids a fresh or resumed wait's stream writes for its first `count` events. */
async function idsOf(wait: RunAgentWaitRef, count: number) {
  const ids = createRunAgentWaitEventIds();
  ids.nameWait(wait);
  return Promise.all(Array.from({ length: count }, () => ids.eventStore.storeEvent("stream", EVENT)));
}

describe("run_agent wait event ids", () => {
  test("every id names its wait and how many events the stream has sent", async () => {
    for (const wait of [WAIT, { requestId: "req-1", agentId: "a", progressToken: null } satisfies RunAgentWaitRef]) {
      const ids = await idsOf(wait, 3);
      expect(ids.map(parseRunAgentWaitEventId)).toEqual([
        { wait, sent: 1 },
        { wait, sent: 2 },
        { wait, sent: 3 },
      ]);
    }
  });

  test("anything that is not a wait's event id names no wait", () => {
    for (const header of [
      null,
      "",
      "bc5446e7-2bb4-4389-8a05-0e5e1cc49152_0",
      "rw1.!!!.1",
      "rw2.W10.1",
      idWith([7, WAIT.agentId, 7], 1234567890),
      idWith([7, WAIT.agentId]),
      idWith([7, "", 7]),
      idWith([7, "x".repeat(121), 7]),
      idWith([{ id: 7 }, WAIT.agentId, 7]),
      idWith([7.5, WAIT.agentId, 7]),
      idWith([7, WAIT.agentId, false]),
      idWith(["y".repeat(201), WAIT.agentId, 7]),
      `rw1.${Buffer.from("not json").toString("base64url")}.1`,
    ]) {
      expect(parseRunAgentWaitEventId(header)).toBeNull();
    }
  });

  test("events carry no id until the call is named a wait, and a fresh wait has sent nothing", async () => {
    const ids = createRunAgentWaitEventIds();
    expect(await ids.eventStore.storeEvent("stream", EVENT)).toBe("");
    expect(ids.nameWait(WAIT)).toBe(0);
    expect(parseRunAgentWaitEventId(await ids.eventStore.storeEvent("stream", EVENT))).toEqual({ wait: WAIT, sent: 1 });
  });

  test("a resumed wait counts on from the event the client holds, so ids and progress never repeat", async () => {
    const held = parseRunAgentWaitEventId((await idsOf(WAIT, 5))[4] ?? null);
    expect(held).toEqual({ wait: WAIT, sent: 5 });
    const resumed = createRunAgentWaitEventIds(held);
    // The tool starts its progress count above what the client already saw.
    expect(resumed.nameWait(WAIT)).toBe(5);
    expect(parseRunAgentWaitEventId(await resumed.eventStore.storeEvent("stream", EVENT))).toEqual({
      wait: WAIT,
      sent: 6,
    });
    // At the largest count an id can carry, the stream stops writing ids rather than one the parse refuses.
    const atCap = createRunAgentWaitEventIds({ wait: WAIT, sent: 999_999_999 });
    expect(atCap.nameWait(WAIT)).toBe(999_999_999);
    expect(await atCap.eventStore.storeEvent("stream", EVENT)).toBe("");
  });

  test("a wait whose id could not be read back gets no ids at all", async () => {
    for (const wait of [
      { ...WAIT, requestId: "r".repeat(201) },
      { ...WAIT, progressToken: "p".repeat(201) },
      // Under 200 characters, but JSON escaping makes the id too long to read back.
      { ...WAIT, requestId: "\u0001".repeat(150) },
    ]) {
      expect(await idsOf(wait, 2)).toEqual(["", ""]);
    }
  });

  test("a resume is the same tools/call wait, with the caller's token and protocol version", async () => {
    const get = new Request("https://studio.example.test/proxy/studio-tools/agents", {
      method: "GET",
      headers: {
        Authorization: "Bearer rt_abc",
        Accept: "text/event-stream",
        "Mcp-Protocol-Version": "2025-11-25",
        Cookie: "not-forwarded=1",
      },
    });
    const post = runAgentWaitResumeRequest(get, WAIT);
    expect(post.method).toBe("POST");
    expect(post.url).toBe(get.url);
    expect(post.headers.get("authorization")).toBe("Bearer rt_abc");
    expect(post.headers.get("mcp-protocol-version")).toBe("2025-11-25");
    expect(post.headers.get("accept")).toBe("application/json, text/event-stream");
    expect(post.headers.get("cookie")).toBeNull();
    expect(await post.json()).toEqual({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "run_agent", arguments: { agent_id: WAIT.agentId }, _meta: { progressToken: 7 } },
    });
    const withoutToken = runAgentWaitResumeRequest(get, { ...WAIT, progressToken: null });
    expect(((await withoutToken.json()) as { params: Record<string, unknown> }).params._meta).toBeUndefined();
  });
});
