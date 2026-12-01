import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import * as chats from "../../api/chats";
import { useConnectableProjects } from "./use-connectable-projects";

const calls: string[] = [];
let answer: (chatId: string) => Promise<{ projects: { id: string; name: string }[] }> = async () => ({ projects: [] });
// A spy, not a module mock, so the real API module is back for every other test file.
const listChatProjects = spyOn(chats, "listChatProjects").mockImplementation((chatId: string) => {
  calls.push(chatId);
  return answer(chatId);
});
afterAll(() => listChatProjects.mockRestore());

let root: Root | null = null;
let result: ReturnType<typeof useConnectableProjects> | null = null;

function Probe({ chatId, open }: { chatId: string; open: boolean }) {
  result = useConnectableProjects(chatId, open);
  return null;
}

async function renderFor(chatId: string, open = true) {
  if (!root) {
    const { document, window } = parseHTML("<html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  }
  const mounted = root;
  await act(async () => mounted.render(<Probe chatId={chatId} open={open} />));
  if (!result) throw new Error("not rendered");
  return result;
}

afterEach(async () => {
  const mounted = root;
  if (mounted) await act(async () => mounted.unmount());
  root = null;
  result = null;
  calls.length = 0;
});

describe("useConnectableProjects", () => {
  test("loads the group's own projects when the picker opens", async () => {
    answer = async () => ({ projects: [{ id: "p1", name: "Site" }] });
    expect((await renderFor("g1", false)).list).toEqual({ status: "loading" });
    expect(calls).toEqual([]);
    expect((await renderFor("g1")).list).toEqual({ status: "ready", projects: [{ id: "p1", name: "Site" }] });
    expect(calls).toEqual(["g1"]);
  });

  test("a failed load is a failure with a retry, not an empty list", async () => {
    answer = () => Promise.reject(new Error("network down"));
    expect((await renderFor("g1")).list).toEqual({ status: "failed" });
    answer = async () => ({ projects: [{ id: "p1", name: "Site" }] });
    await act(async () => result?.retry());
    expect(result?.list).toEqual({ status: "ready", projects: [{ id: "p1", name: "Site" }] });
    expect(calls).toEqual(["g1", "g1"]);
  });

  test("reopening starts at loading again, not at the last answer", async () => {
    answer = async () => ({ projects: [{ id: "p1", name: "Site" }] });
    await renderFor("g1");
    await renderFor("g1", false);
    let finish: (value: { projects: { id: string; name: string }[] }) => void = () => {};
    answer = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    expect((await renderFor("g1")).list).toEqual({ status: "loading" });
    await act(async () => finish({ projects: [] }));
    expect(result?.list).toEqual({ status: "ready", projects: [] });
  });

  test("an earlier group's late answer never shows in the next group", async () => {
    let finishFirst: (value: { projects: { id: string; name: string }[] }) => void = () => {};
    answer = (chatId) =>
      chatId === "g1"
        ? new Promise((resolve) => {
            finishFirst = resolve;
          })
        : Promise.resolve({ projects: [{ id: "p2", name: "Other" }] });
    await renderFor("g1");
    expect((await renderFor("g2")).list).toEqual({ status: "ready", projects: [{ id: "p2", name: "Other" }] });
    await act(async () => finishFirst({ projects: [{ id: "p1", name: "Stale" }] }));
    expect(result?.list).toEqual({ status: "ready", projects: [{ id: "p2", name: "Other" }] });
  });
});
