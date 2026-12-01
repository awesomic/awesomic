import { describe, expect, test } from "bun:test";
import type { CdpClient } from "../cdp.ts";
import { CdpCommandError } from "../errors.ts";
import { childFrameTargets, frameIds, iframeTargetIds, isGoneError, redactPageText } from "../page-tools.ts";
import { REDACTED } from "../redact.ts";

type Field = { names: string[]; value: string };

/**
 * A page whose sessions, frames and iframe targets are given; each frame's
 * isolated world answers with that frame's sensitive fields. `frame@session`
 * pairs in `unreadable` refuse an isolated world (an out-of-process frame seen
 * from its parent's session). `failures` makes one method fail with the given
 * error, for a frame (`frame@session`, isolated world and evaluate) or a target
 * (attach).
 */
function fakePage(page: {
  trees: Record<string, unknown>;
  fields: Record<string, Field[]>;
  targets: Array<Record<string, unknown>>;
  unreadable?: string[];
  failures?: Record<string, Error>;
}) {
  const calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = [];
  const contexts = new Map<number, string>();
  const cdp = {
    send: async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      calls.push({ method, params, ...(sessionId ? { sessionId } : {}) });
      switch (method) {
        case "Page.getFrameTree":
          return { frameTree: page.trees[sessionId ?? ""] };
        case "Page.createIsolatedWorld": {
          const frameId = String(params.frameId);
          if (page.unreadable?.includes(`${frameId}@${sessionId}`))
            throw new CdpCommandError(method, -32000, "No frame for given id found");
          const failure = page.failures?.[`${frameId}@${sessionId}`];
          if (failure) throw failure;
          const id = contexts.size + 1;
          contexts.set(id, frameId);
          return { executionContextId: id };
        }
        case "Runtime.evaluate":
          return { result: { value: page.fields[contexts.get(Number(params.contextId)) ?? ""] ?? [] } };
        case "Target.getTargets":
          return { targetInfos: page.targets };
        case "Target.attachToTarget": {
          const failure = page.failures?.[String(params.targetId)];
          if (failure) throw failure;
          return { sessionId: `S-${String(params.targetId)}` };
        }
        default:
          return {};
      }
    },
  } as unknown as CdpClient;
  return { cdp, calls };
}

describe("frames read for redaction", () => {
  test("frame ids come main frame first, then children", () => {
    const tree = {
      frame: { id: "main" },
      childFrames: [{ frame: { id: "a" }, childFrames: [{ frame: { id: "a1" } }] }, { frame: { id: "b" } }],
    };
    expect(frameIds(tree)).toEqual(["main", "a", "b", "a1"]);
    expect(frameIds(undefined)).toEqual([]);
  });

  test("iframe targets under a known frame are read; other tabs' and seen ones are not", () => {
    const targets = [
      { type: "iframe", targetId: "pay", parentFrameId: "main" },
      { type: "iframe", targetId: "elsewhere", parentFrameId: "other-tab" },
      { type: "iframe", targetId: "unparented" },
      { type: "iframe", targetId: "done", parentFrameId: "main" },
      { type: "page", targetId: "main", parentFrameId: "main" },
      "junk",
    ];
    expect(childFrameTargets(targets, new Set(["main"]), new Set(["done"]))).toEqual(["pay", "unparented"]);
    expect(childFrameTargets(null, new Set(), new Set())).toEqual([]);
    expect([...iframeTargetIds(targets)]).toEqual(["pay", "elsewhere", "unparented", "done"]);
  });

  test("only Chrome's answers for a frame, target, session or context that no longer exists mean gone", () => {
    for (const message of [
      "No frame for given id found",
      "No target with given id found",
      "Session with given id not found.",
      "Session not found",
      "Cannot find context with specified id",
      "Execution context was destroyed.",
      "Inspected target navigated or closed",
    ]) {
      expect(isGoneError(new CdpCommandError("X", -32000, message))).toBe(true);
    }
    expect(isGoneError(new CdpCommandError("Runtime.evaluate", -32000, "Internal error"))).toBe(false);
    expect(isGoneError(new CdpCommandError("Runtime.evaluate", -1, "timed out"))).toBe(false);
    expect(isGoneError(new Error("No frame for given id found"))).toBe(false);
    expect(isGoneError(new Error("browser closed"))).toBe(false);
  });
});

describe("page text redaction across frames", () => {
  test("values typed in the page, a same-process frame and a cross-site iframe (nested) are all redacted", async () => {
    const { cdp, calls } = fakePage({
      trees: {
        S: { frame: { id: "main" }, childFrames: [{ frame: { id: "same" } }, { frame: { id: "pay" } }] },
        "S-pay": { frame: { id: "pay" } },
        "S-inner": { frame: { id: "inner" } },
      },
      fields: {
        main: [{ names: ["Password"], value: "hunter2-secret" }],
        same: [{ names: ["Code"], value: "937451" }],
        pay: [{ names: ["Card number"], value: "5555555555554444" }],
        inner: [{ names: ["CVC"], value: "8642" }],
      },
      targets: [
        { type: "iframe", targetId: "pay", parentFrameId: "main" },
        { type: "iframe", targetId: "inner", parentFrameId: "pay" },
        { type: "iframe", targetId: "elsewhere", parentFrameId: "other-tab" },
      ],
      // Seen from the tab's own session, the cross-site frame has no world to read; its own session does.
      unreadable: ["pay@S"],
    });
    const text = [
      '- textbox "Password": hunter2-secret',
      '- textbox "Code": 937451',
      '- Iframe "Payment"',
      '  - textbox "Card number": 5555555555554444',
      '  - textbox "CVC": 8642',
      '- textbox "Email": person@example.com',
    ].join("\n");
    const out = await redactPageText(cdp, "S", text);
    for (const secret of ["hunter2-secret", "937451", "5555555555554444", "8642"]) expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
    expect(out).toContain("person@example.com");
    // Each cross-site frame is attached, read and let go; another tab's iframe is never touched.
    const attached = calls.filter((c) => c.method === "Target.attachToTarget").map((c) => c.params.targetId);
    expect(attached).toEqual(["pay", "inner"]);
    const detached = calls.filter((c) => c.method === "Target.detachFromTarget").map((c) => c.params.sessionId);
    expect(detached).toEqual(["S-pay", "S-inner"]);
  });

  test("the main frame must be readable; a page without one fails rather than going out unredacted", async () => {
    const { cdp } = fakePage({ trees: { S: undefined }, fields: {}, targets: [] });
    await expect(redactPageText(cdp, "S", '- textbox "Code": 937451')).rejects.toThrow();
    const unreadable = fakePage({
      trees: { S: { frame: { id: "main" } } },
      fields: {},
      targets: [],
      unreadable: ["main@S"],
    });
    await expect(redactPageText(unreadable.cdp, "S", '- textbox "Code": 937451')).rejects.toThrow();
  });

  const CARD_TEXT = '- textbox "Card number": 5555555555554444';
  const card = [{ names: ["Card number"], value: "5555555555554444" }];

  test("a page with more frames than can be read fails instead of leaving the last ones unredacted", async () => {
    const children = Array.from({ length: 120 }, (_, i) => ({ frame: { id: `f${i}` } }));
    const { cdp } = fakePage({
      trees: { S: { frame: { id: "main" }, childFrames: children } },
      fields: { f119: card },
      targets: [],
    });
    await expect(redactPageText(cdp, "S", CARD_TEXT)).rejects.toThrow(/too many frames/);
  });

  test("cross-site iframes nested deeper than can be followed fail the read", async () => {
    const depth = 24;
    const trees: Record<string, unknown> = { S: { frame: { id: "main" }, childFrames: [{ frame: { id: "o0" } }] } };
    const targets: Array<Record<string, unknown>> = [];
    for (let i = 0; i < depth; i += 1) {
      trees[`S-o${i}`] = { frame: { id: `o${i}` }, childFrames: [{ frame: { id: `o${i + 1}` } }] };
      targets.push({ type: "iframe", targetId: `o${i}`, parentFrameId: i === 0 ? "main" : `o${i - 1}` });
    }
    // A frame's child target is found once that frame is known: about two levels per discovery round.
    const { cdp } = fakePage({ trees, fields: { [`o${depth - 1}`]: card }, targets });
    await expect(redactPageText(cdp, "S", CARD_TEXT)).rejects.toThrow(/too many frames/);
  });

  test("each cross-site iframe counts once, not in its parent's frame tree and again as its own target", async () => {
    // 99 frames read in the tab's session plus one cross-site frame: exactly the cap.
    const children = [...Array.from({ length: 98 }, (_, i) => ({ frame: { id: `f${i}` } })), { frame: { id: "pay" } }];
    const { cdp, calls } = fakePage({
      trees: { S: { frame: { id: "main" }, childFrames: children }, "S-pay": { frame: { id: "pay" } } },
      fields: { pay: card },
      targets: [{ type: "iframe", targetId: "pay", parentFrameId: "main" }],
    });
    const out = await redactPageText(cdp, "S", CARD_TEXT);
    expect(out).not.toContain("5555555555554444");
    // The cross-site frame is read in its own session only.
    const worlds = calls.filter((c) => c.method === "Page.createIsolatedWorld" && c.params.frameId === "pay");
    expect(worlds.map((c) => c.sessionId)).toEqual(["S-pay"]);
  });

  test("a child frame whose read breaks while it is still there fails the read", async () => {
    const sameProcess = fakePage({
      trees: { S: { frame: { id: "main" }, childFrames: [{ frame: { id: "same" } }] } },
      fields: { same: card },
      targets: [],
      failures: { "same@S": new CdpCommandError("Page.createIsolatedWorld", -32000, "Internal error") },
    });
    await expect(redactPageText(sameProcess.cdp, "S", CARD_TEXT)).rejects.toThrow(/Internal error/);
    const crossSite = fakePage({
      trees: {
        S: { frame: { id: "main" }, childFrames: [{ frame: { id: "pay" } }] },
        "S-pay": { frame: { id: "pay" } },
      },
      fields: { pay: card },
      targets: [{ type: "iframe", targetId: "pay", parentFrameId: "main" }],
      failures: { "pay@S-pay": new CdpCommandError("Runtime.evaluate", -1, "timed out") },
    });
    await expect(redactPageText(crossSite.cdp, "S", CARD_TEXT)).rejects.toThrow(/timed out/);
    const attachRefused = fakePage({
      trees: { S: { frame: { id: "main" }, childFrames: [{ frame: { id: "pay" } }] } },
      fields: {},
      targets: [{ type: "iframe", targetId: "pay", parentFrameId: "main" }],
      failures: { pay: new CdpCommandError("Target.attachToTarget", -32000, "Not allowed") },
    });
    await expect(redactPageText(attachRefused.cdp, "S", CARD_TEXT)).rejects.toThrow(/Not allowed/);
  });

  test("an iframe that went away before it could be read is skipped; the rest is still redacted", async () => {
    const { cdp } = fakePage({
      trees: {
        S: {
          frame: { id: "main" },
          childFrames: [{ frame: { id: "gone" } }, { frame: { id: "pay" } }, { frame: { id: "same" } }],
        },
        "S-pay": { frame: { id: "pay" } },
      },
      fields: { pay: card, same: [{ names: ["Code"], value: "937451" }] },
      targets: [
        { type: "iframe", targetId: "gone", parentFrameId: "main" },
        { type: "iframe", targetId: "pay", parentFrameId: "main" },
      ],
      failures: {
        gone: new CdpCommandError("Target.attachToTarget", -32602, "No target with given id found"),
      },
    });
    const out = await redactPageText(cdp, "S", `${CARD_TEXT}\n- textbox "Code": 937451`);
    expect(out).not.toContain("5555555555554444");
    expect(out).not.toContain("937451");
    const vanished = fakePage({
      trees: { S: { frame: { id: "main" }, childFrames: [{ frame: { id: "same" } }] } },
      fields: {},
      targets: [],
      failures: { "same@S": new CdpCommandError("Runtime.evaluate", -32000, "Cannot find context with specified id") },
    });
    expect(await redactPageText(vanished.cdp, "S", "- heading")).toBe("- heading");
  });
});
