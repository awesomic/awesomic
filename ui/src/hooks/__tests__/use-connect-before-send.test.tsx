import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const modelAccessApi = await import("../../api/model-access");
const { useAuthStore } = await import("../../stores/auth-store");
const { useAwesomicConnectionStore } = await import("../../stores/awesomic-connection-store");
const { useModelAccessStore } = await import("../../stores/model-access-store");
const { useConnectBeforeSend, useGatedSubmit } = await import("../use-connect-before-send");

type Gate = ReturnType<typeof useConnectBeforeSend>;
const GROUPS = [
  {
    provider: "claude" as const,
    rows: [{ option: { id: "claude-sonnet-5-5" }, locked: false, hiddenSelected: false }],
  },
  { provider: "codex" as const, rows: [{ option: { id: "gpt-6.1-terra" }, locked: false, hiddenSelected: false }] },
] as never;

let root: Root | null = null;
const latest: { gate: Gate | null; send: ((project: string) => Promise<void>) | null } = { gate: null, send: null };
let sent: string[] = [];
let switched: string[] = [];
const DEFAULT_PROMPT = "  Landing page for my coffee brand ";

function Probe({ model, prompt = DEFAULT_PROMPT }: { model: string; prompt?: string }) {
  const gate = useConnectBeforeSend({
    enabled: true,
    selectedModel: model,
    modelGroups: GROUPS,
    switchModel: (next) => switched.push(next),
    prompt,
    projectId: null,
  });
  latest.gate = gate;
  latest.send = useGatedSubmit(gate, async (project: string) => {
    sent.push(`${project}:${model}`);
  });
  return null;
}

function selfHosted() {
  useAwesomicConnectionStore.setState({
    connection: {
      enabled: true,
      awesomicUrl: "https://awesomic.com",
      status: "disconnected",
      canManage: true,
      teamId: null,
      connectedBy: null,
      connectedAt: null,
      lastContentSyncAt: null,
    },
  });
}

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  sent = [];
  switched = [];
  useAuthStore.setState({ user: { id: "u1", email: "owner@x.invalid", name: "Owner", role: "admin" } as never });
  useModelAccessStore.setState({ access: null });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  mock.restore();
  useAwesomicConnectionStore.setState({ connection: null });
});

async function render(model = "gpt-6.1-terra", prompt = DEFAULT_PROMPT) {
  await act(async () => root?.render(<Probe model={model} prompt={prompt} />));
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

test("nothing can run for an admin: the sheet opens with the prompt pinned, and Powered runs the original send", async () => {
  selfHosted();
  let status: "none" | "ready" = "none";
  spyOn(modelAccessApi, "getModelAccess").mockImplementation(async () => ({
    status,
    canManage: true,
    models: [],
    keys: [],
  }));
  await render();
  await act(async () => {
    await latest.send?.("p1");
  });

  expect(sent).toEqual([]);
  expect(latest.gate?.sheet).toMatchObject({ open: true, mode: "connect", prompt: "Landing page for my coffee brand" });

  status = "ready";
  await act(async () => latest.gate?.sheet.onPowered());
  await flush();
  expect(latest.gate?.sheet.open).toBe(false);
  expect(sent).toEqual(["p1:gpt-6.1-terra"]);
});

test("the picked model can't run but Claude can: the composer switches and sends", async () => {
  selfHosted();
  useModelAccessStore.setState({
    access: {
      status: "ready",
      canManage: true,
      models: [
        { id: "gpt-6.1-terra", provider: "codex", runnable: false },
        { id: "claude-sonnet-5-5", provider: "claude", runnable: true },
      ],
    },
  });
  await render();
  await act(async () => {
    await latest.send?.("p1");
  });
  await flush();
  expect(switched).toEqual(["claude-sonnet-5-5"]);
  expect(sent).toHaveLength(1);
});

test("Awesomic's own cloud (or an unknown connection) sends untouched", async () => {
  useModelAccessStore.setState({ access: { status: "none", canManage: true } });
  await render();
  await act(async () => {
    await latest.send?.("p1");
  });
  expect(sent).toEqual(["p1:gpt-6.1-terra"]);
  expect(latest.gate?.sheet.open).toBe(false);
});

test("a prompt edited while the check answers is not sent", async () => {
  selfHosted();
  let answer: (value: Awaited<ReturnType<typeof modelAccessApi.getModelAccess>>) => void = () => undefined;
  spyOn(modelAccessApi, "getModelAccess").mockImplementation(
    () => new Promise((resolve) => (answer = resolve)) as ReturnType<typeof modelAccessApi.getModelAccess>,
  );
  await render("gpt-6.1-terra", "Prompt A");
  let pending: Promise<void> | undefined;
  await act(async () => {
    pending = latest.send?.("p1");
  });
  await render("gpt-6.1-terra", "Prompt B, still typing");
  await act(async () => {
    answer({ status: "ready", canManage: true, models: [{ id: "gpt-6.1-terra", provider: "codex", runnable: true }] });
    await pending;
  });
  await flush();
  expect(sent).toEqual([]);
  expect(latest.gate?.sheet.open).toBe(false);
});
