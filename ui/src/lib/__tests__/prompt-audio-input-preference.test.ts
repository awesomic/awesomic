import { describe, expect, it } from "bun:test";
import { readPromptAudioInputPreference, writePromptAudioInputPreference } from "../prompt-audio-input-preference";
import { STORAGE_KEYS } from "../storage-keys";

function preferenceStorage(initialValue: string | null = null) {
  let value = initialValue;
  return {
    getItem: () => value,
    setItem: (_key: string, nextValue: string) => {
      value = nextValue;
    },
    removeItem: () => {
      value = null;
    },
  };
}

describe("prompt audio input preference", () => {
  it("pins the browser storage key", () => {
    expect(STORAGE_KEYS.promptAudioInputDevice).toBe("somic.prompt_audio_input_device");
  });

  it("round-trips a non-empty microphone device id", () => {
    const storage = preferenceStorage();

    writePromptAudioInputPreference("mic-usb", storage);

    expect(readPromptAudioInputPreference(storage)).toBe("mic-usb");
  });

  it("removes the preference when the browser default is selected", () => {
    const storage = preferenceStorage("mic-usb");

    writePromptAudioInputPreference(null, storage);

    expect(readPromptAudioInputPreference(storage)).toBeNull();
  });

  it("ignores empty or inaccessible stored values", () => {
    expect(readPromptAudioInputPreference(preferenceStorage("   "))).toBeNull();
    expect(
      readPromptAudioInputPreference({
        getItem: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
        setItem: () => undefined,
        removeItem: () => undefined,
      }),
    ).toBeNull();
  });

  it("fails open when browser storage rejects writes", () => {
    expect(() =>
      writePromptAudioInputPreference("mic-usb", {
        getItem: () => null,
        setItem: () => {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        },
        removeItem: () => {
          throw new DOMException("Blocked", "SecurityError");
        },
      }),
    ).not.toThrow();
  });
});
