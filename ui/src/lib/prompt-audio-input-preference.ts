import { STORAGE_KEYS } from "./storage-keys";

interface PromptAudioInputPreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): PromptAudioInputPreferenceStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Some embedded/private browser contexts deny access to the storage object itself.
    return null;
  }
}

export function readPromptAudioInputPreference(
  storage: PromptAudioInputPreferenceStorage | null = browserStorage(),
): string | null {
  try {
    const deviceId = storage?.getItem(STORAGE_KEYS.promptAudioInputDevice) ?? null;
    return deviceId?.trim() ? deviceId : null;
  } catch {
    // A blocked preference read must not block microphone capture.
    return null;
  }
}

export function writePromptAudioInputPreference(
  deviceId: string | null,
  storage: PromptAudioInputPreferenceStorage | null = browserStorage(),
): void {
  try {
    if (deviceId?.trim()) {
      storage?.setItem(STORAGE_KEYS.promptAudioInputDevice, deviceId);
    } else {
      storage?.removeItem(STORAGE_KEYS.promptAudioInputDevice);
    }
  } catch {
    // Storage may be unavailable in private or embedded contexts; the in-memory selection still works.
  }
}
