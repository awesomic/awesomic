import { describe, expect, test } from "bun:test";
import { parseChatLinkTarget } from "./gallery-detect.ts";

const ID = "0b6f2a54-8a51-4f3a-9d7e-5c1f0e2a7b31";

describe("parseChatLinkTarget", () => {
  test("reads the task id from a task link, query and hash ignored", () => {
    for (const link of [
      `https://studio.example.test/tasks/${ID}`,
      ` http://studio.localhost:5173/tasks/${ID}?preview=1#top `,
    ]) {
      expect(parseChatLinkTarget(link)).toEqual({ kind: "task", id: ID });
    }
  });

  test("reads the session id from a shared preview link", () => {
    expect(parseChatLinkTarget(`https://studio.example.test/share/agent/${ID}/preview?file=a.html`)).toEqual({
      kind: "session",
      id: ID,
    });
  });

  test("reads the item id from a showcase link", () => {
    expect(parseChatLinkTarget(`https://studio.example.test/showcase/${ID}?preview=1`)).toEqual({
      kind: "showcase",
      id: ID,
    });
  });

  test("anything else, including paths the submit form never sends, is not a chat link", () => {
    for (const link of [
      `https://studio.example.test/t/${ID}`,
      `https://studio.example.test/inbox/${ID}`,
      `https://studio.example.test/agent-v2/${ID}`,
      `https://studio.example.test/tasks/${ID}/files`,
      `https://studio.example.test/projects/${ID}`,
      `https://studio.example.test/share/agent/${ID}`,
      "https://studio.example.test/tasks/------------------------------------",
      `/tasks/${ID}`,
      "",
      "http://[bad",
    ]) {
      expect(parseChatLinkTarget(link)).toBeNull();
    }
  });
});
