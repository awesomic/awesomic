import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ChatDetail } from "../../api/chat-v1-types";
import { useGroupProjectPicker } from "./use-group-project-picker";

let root: Root | null = null;
let picker: ReturnType<typeof useGroupProjectPicker> | null = null;

function Probe({ chatId }: { chatId: string }) {
  picker = useGroupProjectPicker(chatId);
  return null;
}

async function renderFor(chatId: string) {
  if (!root) {
    const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  }
  const mounted = root;
  await act(async () => mounted.render(<Probe chatId={chatId} />));
  if (!picker) throw new Error("not rendered");
  return picker;
}

const chat = (id: string) => ({ id, project: { id: "p1", name: "Site" } }) as unknown as ChatDetail;

afterEach(async () => {
  const mounted = root;
  if (mounted) await act(async () => mounted.unmount());
  root = null;
  picker = null;
});

describe("useGroupProjectPicker", () => {
  test("an agent call waits for the project connected in its own group", async () => {
    let answer: Promise<ChatDetail | null> = Promise.resolve(null);
    const first = await renderFor("g1");
    await act(async () => {
      answer = first.request();
    });
    expect(picker?.open).toBe(true);
    expect(picker?.reason).toBe("agent");
    await act(async () => picker?.close(chat("g1")));
    expect(await answer).toEqual(chat("g1"));
    expect(picker?.open).toBe(false);
  });

  test("leaving the group closes its picker and answers the waiting call with null", async () => {
    let answer: Promise<ChatDetail | null> = Promise.resolve(null);
    const first = await renderFor("g1");
    await act(async () => {
      answer = first.request();
    });
    const second = await renderFor("g2");
    expect(second.open).toBe(false);
    expect(await answer).toBeNull();
    // A connect for the first group that lands late resolves nothing and opens nothing here.
    await act(async () => second.close(chat("g1")));
    expect(picker?.open).toBe(false);
  });

  test("a late close from the group the viewer left leaves the next group's picker and call alone", async () => {
    const first = await renderFor("g1");
    await act(async () => first.manage());
    const staleClose = first.close;
    const second = await renderFor("g2");
    let answer: Promise<ChatDetail | null> | null = null;
    await act(async () => {
      answer = second.request();
    });
    await act(async () => staleClose(null));
    expect(picker?.open).toBe(true);
    let settled = false;
    void answer?.then(() => {
      settled = true;
    });
    await act(async () => {});
    expect(settled).toBe(false);
    await act(async () => picker?.close(chat("g2")));
    expect(await answer).toEqual(chat("g2"));
  });

  test("a project connected to another group never answers this group's call", async () => {
    let answer: Promise<ChatDetail | null> = Promise.resolve(null);
    const first = await renderFor("g1");
    await act(async () => {
      answer = first.request();
    });
    await act(async () => picker?.close(chat("g2")));
    expect(await answer).toBeNull();
  });

  test("a second agent call while one waits answers the first with null", async () => {
    const first = await renderFor("g1");
    let earlier: Promise<ChatDetail | null> | null = null;
    let later: Promise<ChatDetail | null> | null = null;
    await act(async () => {
      earlier = first.request();
    });
    await act(async () => {
      later = picker?.request() ?? null;
    });
    expect(await earlier).toBeNull();
    await act(async () => picker?.close(chat("g1")));
    expect(await later).toEqual(chat("g1"));
  });

  test("the header chip opens it to manage, with no call waiting", async () => {
    const first = await renderFor("g1");
    await act(async () => first.manage());
    expect(picker?.open).toBe(true);
    expect(picker?.reason).toBe("manage");
  });
});
