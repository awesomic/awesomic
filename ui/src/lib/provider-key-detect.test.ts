import { describe, expect, it } from "bun:test";
import {
  detectedKeyLabel,
  detectPastedKeyInPrompt,
  detectProviderKey,
  maskProviderKey,
  normalizePastedKey,
} from "./provider-key-detect";

const TAIL = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-X4kQ";

describe("detectProviderKey", () => {
  it("routes each published prefix to its provider, most specific first", () => {
    expect(detectProviderKey(`sk-ant-oat01-${TAIL}`)).toEqual({ kind: "claude_plan", key: `sk-ant-oat01-${TAIL}` });
    expect(detectProviderKey(`sk-ant-api03-${TAIL}`)).toMatchObject({ kind: "api_key", provider: "anthropic" });
    expect(detectProviderKey(`sk-or-v1-${TAIL}`)).toMatchObject({ kind: "api_key", provider: "openrouter" });
    expect(detectProviderKey(`sk-proj-${TAIL}`)).toMatchObject({ kind: "api_key", provider: "openai" });
    expect(detectProviderKey(`sk-${TAIL}`)).toMatchObject({ kind: "api_key", provider: "openai" });
  });

  it("refuses what it can't place: unknown prefixes, other Anthropic credentials, words, short strings", () => {
    expect(detectProviderKey(`AIza${TAIL}`)).toBeNull();
    expect(detectProviderKey(`sk-ant-admin01-${TAIL}`)).toBeNull();
    expect(detectProviderKey("sk-short")).toBeNull();
    expect(detectProviderKey("")).toBeNull();
    expect(detectProviderKey(`sk-ant-api03-${TAIL} and more words`)).toBeNull();
  });

  it("strips what people copy along with a key: env names, export, quotes, Bearer, spaces", () => {
    const key = `sk-ant-api03-${TAIL}`;
    expect(normalizePastedKey(`  ANTHROPIC_API_KEY=${key}\n`)).toBe(key);
    expect(normalizePastedKey(`export ANTHROPIC_API_KEY="${key}"`)).toBe(key);
    expect(normalizePastedKey(`Bearer ${key}`)).toBe(key);
    expect(normalizePastedKey(`'${key}'`)).toBe(key);
  });
});

describe("detectPastedKeyInPrompt", () => {
  it("catches a paste that is only a key", () => {
    expect(detectPastedKeyInPrompt(`sk-ant-api03-${TAIL}`)).toMatchObject({ provider: "anthropic" });
    expect(detectPastedKeyInPrompt(` sk-ant-oat01-${TAIL} `)).toMatchObject({ kind: "claude_plan" });
  });

  it("leaves prose alone, even prose that quotes a key", () => {
    expect(detectPastedKeyInPrompt(`Use this key sk-ant-api03-${TAIL} for the demo`)).toBeNull();
    expect(detectPastedKeyInPrompt("Landing page for my coffee subscription brand")).toBeNull();
    expect(detectPastedKeyInPrompt(`ANTHROPIC_API_KEY=sk-ant-api03-${TAIL}`)).toMatchObject({ provider: "anthropic" });
  });
});

describe("maskProviderKey", () => {
  it("shows only the public prefix and the last four characters", () => {
    expect(maskProviderKey(`sk-ant-api03-${TAIL}`)).toBe("sk-ant-api03-••••••••X4kQ");
    expect(maskProviderKey(`sk-or-v1-${TAIL}`)).toBe("sk-or-v1-••••••••X4kQ");
    expect(maskProviderKey(`sk-proj-${TAIL}`)).toBe("sk-proj-••••••••X4kQ");
    expect(maskProviderKey(`sk-ant-oat01-${TAIL}`)).not.toContain("AbCd");
  });

  it("names what was detected", () => {
    expect(detectedKeyLabel({ kind: "claude_plan", key: "x" })).toBe("Claude plan token");
    expect(detectedKeyLabel({ kind: "api_key", provider: "openai", key: "x" })).toBe("OpenAI key");
  });
});
