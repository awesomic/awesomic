import { describe, expect, test } from "bun:test";
import { CdpClient, type CdpMessage, CdpRouter, NulFramer } from "../cdp.ts";

function setup() {
  const written: CdpMessage[] = [];
  const router = new CdpRouter((raw) => written.push(JSON.parse(raw)));
  const guestGot: CdpMessage[] = [];
  const guest = router.connect((message) => guestGot.push(message), { guest: true });
  const host = new CdpClient(router);
  const reply = (index: number, result: Record<string, unknown>) => {
    const sent = written[index];
    router.receive(JSON.stringify({ id: sent?.id, result, ...(sent?.sessionId ? { sessionId: sent.sessionId } : {}) }));
  };
  return { router, written, guest, guestGot, host, reply };
}

describe("CDP router", () => {
  test("ids are rewritten and responses return to their sender with the original id", async () => {
    const { written, guest, guestGot, host, reply } = setup();
    guest.send({ id: 1, method: "Browser.getVersion" });
    const hostCall = host.send("Browser.getVersion");
    expect(written.map((m) => m.id)).toEqual([1, 2]);
    reply(1, { product: "host" });
    reply(0, { product: "guest" });
    expect(await hostCall).toEqual({ product: "host" });
    expect(guestGot).toEqual([{ id: 1, result: { product: "guest" } }]);
  });

  test("sessions belong to whoever attached; their events go only there", async () => {
    const { router, written, guest, guestGot, host, reply } = setup();
    const hostEvents: unknown[] = [];
    host.on("Page.loadEventFired", (_p, sessionId) => hostEvents.push(sessionId));
    guest.send({ id: 7, method: "Target.attachToTarget", params: { targetId: "T1", flatten: true } });
    router.receive(
      JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId: "G1", targetInfo: { targetId: "T1" } },
      }),
    );
    reply(0, { sessionId: "G1" });
    const attach = host.send("Target.attachToTarget", { targetId: "T1", flatten: true });
    router.receive(
      JSON.stringify({
        method: "Target.attachedToTarget",
        params: { sessionId: "H1", targetInfo: { targetId: "T1" } },
      }),
    );
    reply(1, { sessionId: "H1" });
    expect(await attach).toEqual({ sessionId: "H1" });
    router.receive(JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: "G1" }));
    router.receive(JSON.stringify({ method: "Page.loadEventFired", params: {}, sessionId: "H1" }));
    expect(hostEvents).toEqual(["H1"]);
    expect(guestGot.filter((m) => m.method === "Page.loadEventFired").map((m) => m.sessionId)).toEqual(["G1"]);
    expect(written).toHaveLength(2);
  });

  test("a party cannot send on another party's session", () => {
    const { router, written, guest, guestGot } = setup();
    router.receive(
      JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId: "X", targetInfo: { targetId: "T" } } }),
    );
    guest.send({ id: 3, method: "Runtime.evaluate", sessionId: "HOST-SESSION" });
    expect(written).toHaveLength(1);
    expect(guestGot.at(-1)?.error?.message).toBe("Session not found");
  });

  test("the guest cannot close the browser", () => {
    const { written, guest, guestGot } = setup();
    guest.send({ id: 9, method: "Browser.close" });
    expect(written).toHaveLength(0);
    expect(guestGot[0]).toMatchObject({ id: 9, error: { message: "Not allowed" } });
  });

  test("browser-level events reach every party", () => {
    const { router, guestGot, host } = setup();
    const seen: unknown[] = [];
    host.on("Target.targetCreated", (params) => seen.push(params));
    router.receive(JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "T9" } } }));
    expect(seen).toHaveLength(1);
    expect(guestGot.map((m) => m.method)).toEqual(["Target.targetCreated"]);
  });

  test("a guest that disconnects is detached from its sessions", () => {
    const { written, guest, reply } = setup();
    guest.send({ id: 1, method: "Target.attachToTarget", params: { targetId: "T1", flatten: true } });
    reply(0, { sessionId: "G1" });
    guest.close();
    expect(written.at(-1)).toMatchObject({ method: "Target.detachFromTarget", params: { sessionId: "G1" } });
  });

  test("auto-attached children belong to the parent session's owner", () => {
    const { router, guest, guestGot, reply } = setup();
    guest.send({ id: 1, method: "Target.attachToTarget", params: { targetId: "T1", flatten: true } });
    reply(0, { sessionId: "G1" });
    router.receive(
      JSON.stringify({
        method: "Target.attachedToTarget",
        sessionId: "G1",
        params: { sessionId: "C1", targetInfo: { targetId: "IFRAME" } },
      }),
    );
    router.receive(JSON.stringify({ method: "Runtime.executionContextCreated", sessionId: "C1", params: {} }));
    expect(guestGot.map((m) => m.method).filter(Boolean)).toEqual([
      "Target.attachedToTarget",
      "Runtime.executionContextCreated",
    ]);
  });

  test("command errors and timeouts reject", async () => {
    const { router, written, host } = setup();
    const failing = host.send("Browser.getVersion");
    router.receive(JSON.stringify({ id: written[0]?.id, error: { code: -32000, message: "bad" } }));
    await expect(failing).rejects.toThrow("Browser.getVersion: bad");
    await expect(host.send("Page.reload", {}, undefined, 5)).rejects.toThrow("timed out");
  });

  test("the NUL framer splits and joins pipe chunks", () => {
    const framer = new NulFramer();
    const out: string[] = [];
    const enc = new TextEncoder();
    framer.push(enc.encode('{"a":1}\0{"b"'), (m) => out.push(m));
    framer.push(enc.encode(":2}\0"), (m) => out.push(m));
    expect(out).toEqual(['{"a":1}', '{"b":2}']);
  });
});
