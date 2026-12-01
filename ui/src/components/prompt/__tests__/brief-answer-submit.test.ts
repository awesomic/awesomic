import { describe, expect, test } from "bun:test";
import { BRIEF_ANSWER_FILES_ERROR, type BriefAnswerComposer, submitBriefAnswer } from "../brief-answer-submit";

function fakeComposer(draft: string) {
  const state = { draft, sending: false, error: null as string | null, focused: 0, sendingSeen: [] as boolean[] };
  const composer: BriefAnswerComposer<string> = {
    snapshot: () => state.draft,
    clear: () => {
      state.draft = "";
    },
    restore: (saved) => {
      state.draft = saved;
    },
    setSending: (sending) => {
      state.sending = sending;
      state.sendingSeen.push(sending);
    },
    setError: (message) => {
      state.error = message;
    },
    focus: () => {
      state.focused += 1;
    },
  };
  return { state, composer };
}

describe("submitBriefAnswer", () => {
  test("an answer that lands clears the draft and sends the words once", async () => {
    const { state, composer } = fakeComposer("Home bakers");
    const sent: string[] = [];
    let draftWhileSending: string | null = null;
    await submitBriefAnswer({
      text: "Home bakers",
      hasFiles: false,
      answer: async (text) => {
        draftWhileSending = state.draft;
        sent.push(text);
      },
      composer,
    });
    expect(sent).toEqual(["Home bakers"]);
    expect(draftWhileSending).toBe("");
    expect(state.draft).toBe("");
    expect(state.error).toBeNull();
    expect(state.sendingSeen).toEqual([true, false]);
  });

  test("an answer that fails puts the draft back, says why, and refocuses", async () => {
    const { state, composer } = fakeComposer("Home bakers");
    await submitBriefAnswer({
      text: "Home bakers",
      hasFiles: false,
      answer: async () => {
        throw new Error("The answer could not be saved.");
      },
      composer,
    });
    expect(state.draft).toBe("Home bakers");
    expect(state.error).toBe("The answer could not be saved.");
    expect(state.focused).toBe(1);
    expect(state.sending).toBe(false);
  });

  test("a draft with files is refused and kept for the build", async () => {
    const { state, composer } = fakeComposer("Here is our logo");
    const sent: string[] = [];
    await submitBriefAnswer({
      text: "Here is our logo",
      hasFiles: true,
      answer: async (text) => {
        sent.push(text);
      },
      composer,
    });
    expect(sent).toEqual([]);
    expect(state.draft).toBe("Here is our logo");
    expect(state.error).toBe(BRIEF_ANSWER_FILES_ERROR);
    expect(state.sendingSeen).toEqual([]);
  });

  test("blank words send nothing", async () => {
    const { state, composer } = fakeComposer("   ");
    const sent: string[] = [];
    await submitBriefAnswer({
      text: "   ",
      hasFiles: false,
      answer: async (text) => {
        sent.push(text);
      },
      composer,
    });
    expect(sent).toEqual([]);
    expect(state.draft).toBe("   ");
    expect(state.sendingSeen).toEqual([]);
  });
});
