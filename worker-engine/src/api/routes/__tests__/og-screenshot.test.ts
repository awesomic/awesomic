import { describe, expect, test } from "bun:test";
import { ogScreenshotArtifactPath } from "../og.ts";
import {
  isOgScreenshotFile,
  ogScreenshotAbsPath,
  resetOgScreenshotCooldown,
  scheduleOgScreenshot,
} from "../og-screenshot.ts";

describe("ogScreenshotAbsPath", () => {
  test("maps the public artifact url onto an on-disk artifacts path", () => {
    const abs = ogScreenshotAbsPath("sess-1", "index.html");
    const rel = ogScreenshotArtifactPath("sess-1", "index.html").replace(/^\/artifacts\//, "");
    expect(abs.endsWith(rel)).toBe(true);
    expect(abs).toContain("/artifacts/og/sess-1/");
  });
});

describe("isOgScreenshotFile", () => {
  test("only renders html files", () => {
    expect(isOgScreenshotFile("index.html")).toBe(true);
    expect(isOgScreenshotFile("deck/slide.HTML")).toBe(true);
    expect(isOgScreenshotFile("logo.png")).toBe(false);
    expect(isOgScreenshotFile("")).toBe(false);
  });
});

describe("scheduleOgScreenshot", () => {
  test("captures once per session+file within the cooldown window", () => {
    resetOgScreenshotCooldown();
    const calls: string[] = [];
    const prefixes: string[] = [];
    const capture = async (url: string, _outputPath: string, options: { allowedInternalPrefix: string }) => {
      calls.push(url);
      prefixes.push(options.allowedInternalPrefix);
      return true;
    };
    scheduleOgScreenshot("sess-1", "index.html", capture);
    scheduleOgScreenshot("sess-1", "index.html", capture);
    expect(calls.length).toBe(1);
    expect(calls[0]).toContain("/agent/sessions/sess-1/files/index.html");
    // The render may load only this session's own files from the worker origin.
    expect(prefixes[0]).toMatch(/^http:\/\/localhost:\d+\/agent\/sessions\/sess-1\/files\/$/);
    expect(calls[0]?.startsWith(prefixes[0] ?? "")).toBe(true);
  });

  test("skips non-html and empty session", () => {
    resetOgScreenshotCooldown();
    const calls: string[] = [];
    const capture = async () => {
      calls.push("x");
      return true;
    };
    scheduleOgScreenshot("sess-1", "logo.png", capture);
    scheduleOgScreenshot("", "index.html", capture);
    expect(calls.length).toBe(0);
  });
});
