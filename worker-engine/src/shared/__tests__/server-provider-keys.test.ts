import { afterEach, describe, expect, test } from "bun:test";
import {
  onServerProviderKeyChange,
  replaceStoredServerProviderKeys,
  SERVER_KEY_ENV,
  serverProviderKey,
  serverProviderKeySource,
  setStoredServerProviderKey,
  storedServerProviderKeyEnv,
  withStoredServerProviderKeys,
} from "../server-provider-keys.ts";

// Synthetic values only; nothing here is a real key.
const ENV_ANTHROPIC = "env-anthropic-synthetic";
const STORED_ANTHROPIC = "stored-anthropic-synthetic";

afterEach(() => replaceStoredServerProviderKeys({}));

describe("serverProviderKey", () => {
  test("a non-empty env value wins over a stored key", () => {
    setStoredServerProviderKey("anthropic", STORED_ANTHROPIC);
    const env = { ANTHROPIC_API_KEY: ENV_ANTHROPIC };
    expect(serverProviderKey("anthropic", env)).toBe(ENV_ANTHROPIC);
    expect(serverProviderKeySource("anthropic", env)).toBe("env");
  });

  test("an empty or whitespace env value counts as unset, so the stored key applies", () => {
    setStoredServerProviderKey("anthropic", STORED_ANTHROPIC);
    for (const value of ["", "   ", undefined]) {
      const env = { ANTHROPIC_API_KEY: value };
      expect(serverProviderKey("anthropic", env)).toBe(STORED_ANTHROPIC);
      expect(serverProviderKeySource("anthropic", env)).toBe("stored");
    }
  });

  test("env values are trimmed, and no key at all is undefined with a null source", () => {
    expect(serverProviderKey("openai", { OPENAI_API_KEY: "  sk-synthetic \n" })).toBe("sk-synthetic");
    expect(serverProviderKey("openrouter", {})).toBeUndefined();
    expect(serverProviderKeySource("openrouter", {})).toBeNull();
  });

  test("each provider reads only its own env var", () => {
    const env = { OPENROUTER_API_KEY: "or-synthetic" };
    expect(serverProviderKey("openrouter", env)).toBe("or-synthetic");
    expect(serverProviderKey("anthropic", env)).toBeUndefined();
    expect(serverProviderKey("openai", env)).toBeUndefined();
  });
});

describe("stored overlay", () => {
  test("carries only stored keys that env does not set, under their env var names", () => {
    replaceStoredServerProviderKeys({ anthropic: STORED_ANTHROPIC, openai: "stored-openai", openrouter: "stored-or" });
    const env = { OPENAI_API_KEY: "env-openai", OPENROUTER_API_KEY: "  " };
    expect(storedServerProviderKeyEnv(env)).toEqual({
      [SERVER_KEY_ENV.anthropic]: STORED_ANTHROPIC,
      [SERVER_KEY_ENV.openrouter]: "stored-or",
    });
  });

  test("withStoredServerProviderKeys keeps every env entry and adds the stored-only keys", () => {
    setStoredServerProviderKey("anthropic", STORED_ANTHROPIC);
    const env = { PATH: "/bin", OPENAI_API_KEY: "env-openai" };
    expect(withStoredServerProviderKeys(env)).toEqual({ ...env, ANTHROPIC_API_KEY: STORED_ANTHROPIC });
    expect(withStoredServerProviderKeys({ ANTHROPIC_API_KEY: ENV_ANTHROPIC }).ANTHROPIC_API_KEY).toBe(ENV_ANTHROPIC);
  });

  test("an empty overlay when nothing is stored", () => {
    expect(storedServerProviderKeyEnv({})).toEqual({});
    expect(withStoredServerProviderKeys({ PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });

  test("setting null or blank clears a stored key", () => {
    setStoredServerProviderKey("openrouter", "stored-or");
    setStoredServerProviderKey("openrouter", "  ");
    expect(serverProviderKey("openrouter", {})).toBeUndefined();
    setStoredServerProviderKey("openrouter", "stored-or");
    setStoredServerProviderKey("openrouter", null);
    expect(serverProviderKey("openrouter", {})).toBeUndefined();
  });
});

describe("onServerProviderKeyChange", () => {
  test("notifies on a real change only, per provider, until unsubscribed", () => {
    const seen: string[] = [];
    const unsubscribe = onServerProviderKeyChange((provider) => seen.push(provider));
    setStoredServerProviderKey("anthropic", STORED_ANTHROPIC);
    setStoredServerProviderKey("anthropic", ` ${STORED_ANTHROPIC} `); // same value after trim: no event
    replaceStoredServerProviderKeys({ anthropic: STORED_ANTHROPIC, openai: "stored-openai" });
    setStoredServerProviderKey("anthropic", null);
    unsubscribe();
    setStoredServerProviderKey("openrouter", "stored-or");
    expect(seen).toEqual(["anthropic", "openai", "anthropic"]);
  });

  test("a throwing listener never blocks the save or the other listeners", () => {
    const seen: string[] = [];
    const offBad = onServerProviderKeyChange(() => {
      throw new Error("listener failure");
    });
    const offGood = onServerProviderKeyChange((provider) => seen.push(provider));
    setStoredServerProviderKey("openai", "stored-openai");
    offBad();
    offGood();
    expect(serverProviderKey("openai", {})).toBe("stored-openai");
    expect(seen).toEqual(["openai"]);
  });
});
