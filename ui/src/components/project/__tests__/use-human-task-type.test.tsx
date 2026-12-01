import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

let hang = false;
const calls: Array<{ prompt: string; pinnedTaskTypeId: string | null }> = [];
let answer = {
  enabled: true,
  taskTypeId: "2" as string | null,
  source: "default" as "default" | "inferred" | "pinned" | null,
};
const actual = await import("@/api/human-task");
mock.module("@/api/human-task", () => ({
  ...actual,
  inferHumanTaskType: async (input: { prompt: string; pinnedTaskTypeId: string | null }) => {
    calls.push(input);
    // A Marketplace that never answers: the send's own wait has to run out.
    if (hang) return new Promise<never>(() => undefined);
    return answer;
  },
}));
const { useHumanTaskType } = await import("../use-human-task-type");

// A hook probe needs only a document to mount into.
const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator });
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const container = window.document.getElementById("root") as unknown as HTMLElement;
let root: Root | null = null;
afterEach(() => {
  root?.unmount();
  root = null;
  calls.length = 0;
});

type State = ReturnType<typeof useHumanTaskType>;
let latest: State | null = null;
function Probe(props: { enabled: boolean; prompt: string; pinnedTaskTypeId: string | null }) {
  latest = useHumanTaskType(props);
  return null;
}

async function render(props: { enabled: boolean; prompt: string; pinnedTaskTypeId: string | null }) {
  root ??= createRoot(container);
  await act(async () => root?.render(<Probe {...props} />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

test("pre-fills at once, and re-asks on send when the text changed since the last answer", async () => {
  answer = { enabled: true, taskTypeId: "2", source: "default" };
  await render({ enabled: true, prompt: "", pinnedTaskTypeId: null });
  expect(latest?.enabled).toBe(true);
  expect(latest?.taskTypeId).toBe("2");

  answer = { enabled: true, taskTypeId: "1", source: "inferred" };
  let sent: string | null = null;
  await act(async () => {
    sent = (await latest?.resolveForSend("A new logo for our coffee brand")) ?? null;
  });
  expect(sent).toBe("1");
  expect(calls.at(-1)?.prompt).toBe("A new logo for our coffee brand");
});

test("the client's pick wins over every later inference", async () => {
  answer = { enabled: true, taskTypeId: "2", source: "default" };
  await render({ enabled: true, prompt: "", pinnedTaskTypeId: null });
  await act(async () => latest?.choose("14"));
  answer = { enabled: true, taskTypeId: "1", source: "inferred" };
  let sent: string | null = null;
  await act(async () => {
    sent = (await latest?.resolveForSend("Something else entirely")) ?? null;
  });
  expect(sent).toBe("14");
  expect(latest?.source).toBe("chosen");
});

test("with the Admin switch off there is no type, so the send keeps today's flow", async () => {
  answer = { enabled: false, taskTypeId: null, source: null };
  await render({ enabled: true, prompt: "", pinnedTaskTypeId: null });
  expect(latest?.enabled).toBe(false);
  await render({ enabled: true, prompt: "a flyer for our café", pinnedTaskTypeId: null });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 900)));
  let sent: string | null = "x";
  await act(async () => {
    sent = (await latest?.resolveForSend("a flyer")) ?? null;
  });
  expect(sent).toBeNull();
  // One read told the composer the switch is off; typing and sending ask nothing more.
  expect(calls).toHaveLength(1);
});

test("only the first read skips the debounce, and a send drops the queued keystroke read", async () => {
  answer = { enabled: true, taskTypeId: "2", source: "default" };
  await render({ enabled: true, prompt: "", pinnedTaskTypeId: null });
  expect(calls).toHaveLength(1);
  // Typing right after the first answer waits for a pause instead of asking per keystroke.
  await render({ enabled: true, prompt: "a l", pinnedTaskTypeId: null });
  await render({ enabled: true, prompt: "a lo", pinnedTaskTypeId: null });
  expect(calls).toHaveLength(1);
  answer = { enabled: true, taskTypeId: "6", source: "inferred" };
  let sent: string | null = null;
  await act(async () => {
    sent = (await latest?.resolveForSend("a logo")) ?? null;
  });
  expect(sent).toBe("6");
  await act(async () => new Promise((resolve) => setTimeout(resolve, 900)));
  // One read for the send itself; the queued keystroke read never fires.
  expect(calls.map((call) => call.prompt)).toEqual(["", "a logo"]);
});

test("a send that outwaits a slow answer keeps its type, and a retry of the same text resolves it again", async () => {
  answer = { enabled: true, taskTypeId: "2", source: "default" };
  await render({ enabled: true, prompt: "", pinnedTaskTypeId: null });
  hang = true;
  const realSetTimeout = globalThis.setTimeout;
  // Every timer fires at once, so the send's few-second wait runs out without slowing the test.
  Object.assign(globalThis, { setTimeout: (fn: () => void) => realSetTimeout(fn, 0) });
  let first: string | null = null;
  let retry: string | null = null;
  try {
    await act(async () => {
      first = (await latest?.resolveForSend("a slow logo")) ?? null;
      retry = (await latest?.resolveForSend("a slow logo")) ?? null;
    });
  } finally {
    Object.assign(globalThis, { setTimeout: realSetTimeout });
    hang = false;
  }
  expect(first).toBe("2");
  expect(retry).toBe("2");
  // The retry did not ask again: the same text keeps the type (and so the create key) it was sent with.
  expect(calls.map((call) => call.prompt)).toEqual(["", "a slow logo"]);
});
