import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { makeStorage } from "../../test-utils/storage-polyfill";
import { createCwdFileRequestGuard, isEditableTextMime, normalizeCwdPath, useCwdFile } from "../use-cwd-file";
import { PENDING_FILE_OPEN_RETRY_AT_MS } from "../use-trusted-preview-selection";

let mountedRoot: Root | null = null;
const fetchMock = mock(async () => markdownResponse("# Ready"));

(globalThis as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
(globalThis as unknown as { localStorage: Storage }).localStorage = makeStorage();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => markdownResponse("# Ready"));
});

describe("normalizeCwdPath", () => {
  test("normalizes a workspace-relative file path", () => {
    expect(normalizeCwdPath("/references/./design.md")).toBe("references/design.md");
  });

  test("keeps traversal text visible for the backend sandbox to reject", () => {
    expect(normalizeCwdPath("../design.md")).toBe("../design.md");
  });
});

describe("isEditableTextMime", () => {
  test("allows text and JSON workspace files", () => {
    expect(isEditableTextMime("text/markdown")).toBe(true);
    expect(isEditableTextMime("application/json")).toBe(true);
  });

  test("rejects binary workspace files", () => {
    expect(isEditableTextMime("image/png")).toBe(false);
  });
});

describe("createCwdFileRequestGuard", () => {
  test("rejects a deferred A.md save completion after navigation to B.md", async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const guard = createCwdFileRequestGuard("session-1\u0000A.md");
    const generation = guard.capture();
    const completion = save.then(() => guard.isCurrent(generation));

    guard.setScope("session-1\u0000B.md");
    resolveSave();

    expect(await completion).toBe(false);
  });
});

describe("useCwdFile access loss", () => {
  test("reports a current Markdown load authorization failure through the task access owner", async () => {
    fetchMock.mockImplementationOnce(async () => new Response("", { status: 403 }));
    const onAccessLoss = mock((_error: unknown) => true);
    const { render } = setupCwdFileProbe(onAccessLoss);

    await render({ path: "private.md", accessScopeKey: "task-a:user-a:1" });

    expect(onAccessLoss).toHaveBeenCalledTimes(1);
    expect(onAccessLoss.mock.calls[0]?.[0]).toMatchObject({ status: 403 });
  });

  test("ignores a delayed load authorization failure from the previous principal scope", async () => {
    let resolveFirst: () => void = () => {};
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = () => resolve(new Response("", { status: 403 }));
        }),
    );
    const onAccessLoss = mock((_error: unknown) => true);
    const { render } = setupCwdFileProbe(onAccessLoss);

    await render({ path: "same.md", accessScopeKey: "task-a:user-a:1" }, false);
    await render({ path: "same.md", accessScopeKey: "task-a:user-b:2" });
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onAccessLoss).not.toHaveBeenCalled();
  });

  test("reports a current Markdown save authorization failure through the task access owner", async () => {
    fetchMock
      .mockImplementationOnce(async () => markdownResponse("# Original"))
      .mockImplementationOnce(async () => new Response("", { status: 403 }));
    const onAccessLoss = mock((_error: unknown) => true);
    const { render, result } = setupCwdFileProbe(onAccessLoss);
    await render({ path: "private.md", accessScopeKey: "task-a:user-a:1" });

    await act(async () => {
      await result.current?.save("# Changed").catch(() => null);
    });

    expect(onAccessLoss).toHaveBeenCalledTimes(1);
    expect(onAccessLoss.mock.calls[0]?.[0]).toMatchObject({ status: 403 });
  });

  test("ignores a delayed save authorization failure from the previous principal scope", async () => {
    let resolveSave: () => void = () => {};
    fetchMock
      .mockImplementationOnce(async () => markdownResponse("# Original"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSave = () => resolve(new Response("", { status: 403 }));
          }),
      )
      .mockImplementationOnce(async () => markdownResponse("# New principal"));
    const onAccessLoss = mock((_error: unknown) => true);
    const { render, result } = setupCwdFileProbe(onAccessLoss);
    await render({ path: "same.md", accessScopeKey: "task-a:user-a:1" });

    let saveCompletion: Promise<unknown> = Promise.resolve();
    act(() => {
      saveCompletion = result.current?.save("# Changed").catch(() => null) ?? Promise.resolve();
    });
    await render({ path: "same.md", accessScopeKey: "task-a:user-b:2" });
    await act(async () => {
      resolveSave();
      await saveCompletion;
    });

    expect(onAccessLoss).not.toHaveBeenCalled();
  });

  test("keeps transient Markdown load and save failures local", async () => {
    const onAccessLoss = mock((_error: unknown) => true);
    const { render, result } = setupCwdFileProbe(onAccessLoss);

    fetchMock.mockImplementationOnce(async () => new Response("", { status: 500 }));
    await render({ path: "failed.md", accessScopeKey: "task-a:user-a:1" });
    fetchMock.mockImplementationOnce(async () => new Response("", { status: 500 }));
    await act(async () => {
      await result.current?.save("# Changed").catch(() => null);
    });

    expect(onAccessLoss).not.toHaveBeenCalled();
  });

  test("keeps ordinary missing Markdown load and save failures local", async () => {
    const onAccessLoss = mock((_error: unknown) => true);
    const { render, result } = setupCwdFileProbe(onAccessLoss);

    fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
    await render({ path: "missing.md", accessScopeKey: "task-a:user-a:1" });
    expect(result.current?.state).toMatchObject({ kind: "error", status: 404 });

    fetchMock.mockImplementationOnce(async () => new Response("", { status: 404 }));
    await act(async () => {
      await result.current?.save("# Changed").catch(() => null);
    });

    expect(onAccessLoss).not.toHaveBeenCalled();
  });

  test("keeps network Markdown failures local", async () => {
    fetchMock.mockImplementationOnce(async () => {
      throw new TypeError("network unavailable");
    });
    const onAccessLoss = mock((_error: unknown) => true);
    const { render } = setupCwdFileProbe(onAccessLoss);

    await render({ path: "offline.md", accessScopeKey: "task-a:user-a:1" });

    expect(onAccessLoss).not.toHaveBeenCalled();
  });
});

describe("PENDING_FILE_OPEN_RETRY_AT_MS", () => {
  test("is bounded and outlasts the observed 6.2s sandbox publication gap", () => {
    expect(PENDING_FILE_OPEN_RETRY_AT_MS[0]).toBe(0);
    expect(PENDING_FILE_OPEN_RETRY_AT_MS.at(-1)).toBeGreaterThan(6200);
    expect(PENDING_FILE_OPEN_RETRY_AT_MS.length).toBeLessThanOrEqual(6);
  });
});

function setupCwdFileProbe(onAccessLoss: (error: unknown) => boolean): {
  render: (props: { path: string; accessScopeKey: string }, settle?: boolean) => Promise<void>;
  result: { current: ReturnType<typeof useCwdFile> | null };
} {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    location: window.location,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  const result: { current: ReturnType<typeof useCwdFile> | null } = { current: null };

  function Probe({ path, accessScopeKey }: { path: string; accessScopeKey: string }) {
    result.current = useCwdFile("session-1", path, { accessScopeKey, onAccessLoss });
    return null;
  }

  return {
    result,
    render: async (props, settle = true) => {
      await act(async () => {
        mountedRoot?.render(createElement(Probe, props));
        await Promise.resolve();
        if (settle) {
          await Promise.resolve();
          await Promise.resolve();
        }
      });
    },
  };
}

function markdownResponse(content: string): Response {
  return new Response(content, { status: 200, headers: { "Content-Type": "text/markdown" } });
}
