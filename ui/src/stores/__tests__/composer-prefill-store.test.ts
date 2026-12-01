import { beforeEach, describe, expect, it } from "bun:test";
import { useComposerPrefillStore } from "../composer-prefill-store";

describe("composer-prefill-store", () => {
  beforeEach(() => useComposerPrefillStore.setState({ pending: {} }));

  it("queues prefill text per task", () => {
    useComposerPrefillStore.getState().requestPrefill("task-1", "hello");
    expect(useComposerPrefillStore.getState().pending["task-1"]).toBe("hello");
  });

  it("consumes and clears the pending text (one-shot)", () => {
    useComposerPrefillStore.getState().requestPrefill("task-1", "hello");
    expect(useComposerPrefillStore.getState().consumePrefill("task-1")).toBe("hello");
    expect(useComposerPrefillStore.getState().pending["task-1"]).toBeUndefined();
    expect(useComposerPrefillStore.getState().consumePrefill("task-1")).toBeNull();
  });

  it("queues (appends) a second unconsumed prefill instead of clobbering it", () => {
    const s = useComposerPrefillStore.getState();
    s.requestPrefill("task-1", "first");
    s.requestPrefill("task-1", "second");
    expect(useComposerPrefillStore.getState().consumePrefill("task-1")).toBe("first\nsecond");
  });

  it("keeps tasks independent", () => {
    const s = useComposerPrefillStore.getState();
    s.requestPrefill("a", "AA");
    s.requestPrefill("b", "BB");
    expect(useComposerPrefillStore.getState().consumePrefill("a")).toBe("AA");
    expect(useComposerPrefillStore.getState().pending.b).toBe("BB");
  });
});
