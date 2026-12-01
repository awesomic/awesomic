import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { FeedbackVote } from "../../../../api/message-feedback";
import * as messageFeedbackModule from "../../../../api/message-feedback";
import { useAuthStore } from "../../../../stores/auth-store";
import { resetLiveAuthenticatedState } from "../../../../stores/authenticated-state-registry";
import { installStoragePolyfills } from "../../../../test-utils/storage-polyfill";

const saves: Array<{ messageId: string; vote: FeedbackVote | null; release: () => void }> = [];
const fetched: string[] = [];
const votesByPrincipal: Record<string, Record<string, FeedbackVote>> = { a: { m1: "up" }, b: {} };

mock.module("../../../../api/message-feedback", () => ({
  ...messageFeedbackModule,
  fetchTaskFeedback: async () => {
    const principal = useAuthStore.getState().user?.id ?? "";
    fetched.push(principal);
    return votesByPrincipal[principal] ?? {};
  },
  setMessageFeedback: (messageId: string, vote: FeedbackVote) =>
    new Promise<void>((resolve) => saves.push({ messageId, vote, release: resolve })),
  clearMessageFeedback: (messageId: string) =>
    new Promise<void>((resolve) => saves.push({ messageId, vote: null, release: resolve })),
}));
const { useResultFeedback } = await import("../use-result-feedback");

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let api: ReturnType<typeof useResultFeedback> | null = null;

function Probe() {
  api = useResultFeedback("t1", "m1", true);
  return null;
}

/** Lets the pending votes load and React commit them. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

const signIn = async (id: string | null) => {
  await act(async () => {
    useAuthStore.setState({ user: id ? ({ id } as never) : null });
  });
  await settle();
};

beforeEach(async () => {
  saves.length = 0;
  fetched.length = 0;
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  useAuthStore.setState({ user: { id: "a" } as never });
  await act(async () =>
    root?.render(
      <QueryClientProvider client={client}>
        <Probe />
      </QueryClientProvider>,
    ),
  );
  await settle();
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  api = null;
});

describe("useResultFeedback across accounts", () => {
  test("another account opening the same chat reads its own votes, not the first account's", async () => {
    expect(api?.vote).toBe("up");
    await signIn("b");
    expect(fetched).toEqual(["a", "b"]);
    expect(api?.vote).toBeNull();
  });

  test("a save queued behind a slow one is dropped when the person changes, never sent as the next one", async () => {
    await act(async () => api?.choose("down"));
    await act(async () => api?.choose("up"));
    expect(saves).toHaveLength(1);
    await act(async () => resetLiveAuthenticatedState());
    await signIn("b");
    await act(async () => {
      saves[0]?.release();
    });
    expect(saves).toHaveLength(1);
  });
});
