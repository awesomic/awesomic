import { STORAGE_KEYS } from "./storage-keys";

// Whose notifications were on in this browser or app when its signed-in state was
// last wiped (sign-out, expired session, account switch), with their lock-screen
// privacy choice. Only that same person gets the device back without a first-time
// ask, exactly as they had it; anyone else is asked fresh.

export interface PushDeviceOwner {
  userId: string;
  hidePreview: boolean;
}

export function pushDeviceOwner(): PushDeviceOwner | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEYS.pushDeviceOwner) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const { userId, hidePreview } = parsed as Partial<Record<keyof PushDeviceOwner, unknown>>;
    return typeof userId === "string" && userId && typeof hidePreview === "boolean" ? { userId, hidePreview } : null;
  } catch {
    return null;
  }
}

export function rememberPushDeviceOwner(owner: PushDeviceOwner): void {
  try {
    localStorage.setItem(STORAGE_KEYS.pushDeviceOwner, JSON.stringify(owner));
  } catch {
    return;
  }
}

export function forgetPushDeviceOwner(): void {
  try {
    localStorage.removeItem(STORAGE_KEYS.pushDeviceOwner);
  } catch {
    return;
  }
}
