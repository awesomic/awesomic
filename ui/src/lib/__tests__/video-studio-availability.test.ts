import { afterEach, describe, expect, test } from "bun:test";
import {
  isVideoStudioEnabled,
  setVideoStudioEnabledForTests,
  setVideoStudioEnabledFromServer,
} from "../video-studio-availability";

afterEach(() => {
  setVideoStudioEnabledForTests(null);
  setVideoStudioEnabledFromServer(undefined);
});

describe("video studio availability", () => {
  test("is off before the server has said anything", () => {
    expect(isVideoStudioEnabled()).toBe(false);
  });

  test("only an explicit true from the server turns it on", () => {
    setVideoStudioEnabledFromServer(true);
    expect(isVideoStudioEnabled()).toBe(true);
    for (const value of [false, undefined, 1 as unknown as boolean, "true" as unknown as boolean]) {
      setVideoStudioEnabledFromServer(true);
      setVideoStudioEnabledFromServer(value);
      expect(isVideoStudioEnabled()).toBe(false);
    }
  });

  test("a test override wins over the server in both directions, and null gives the server back", () => {
    setVideoStudioEnabledFromServer(false);
    setVideoStudioEnabledForTests(true);
    expect(isVideoStudioEnabled()).toBe(true);
    setVideoStudioEnabledFromServer(true);
    setVideoStudioEnabledForTests(false);
    expect(isVideoStudioEnabled()).toBe(false);
    setVideoStudioEnabledForTests(null);
    expect(isVideoStudioEnabled()).toBe(true);
  });
});
