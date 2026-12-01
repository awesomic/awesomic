import { createHmac, timingSafeEqual } from "node:crypto";
import {
  deriveSomicSecretSubkeyFromKeyMaterial,
  getSomicSecretEncryptionKeyStartupMaterial,
} from "@/secrets/key-material.ts";

export const CHAT_CONTEXT_RECEIPT_HKDF_INFO = "somic/chat-context-receipt/v2";
export const CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO = "somic/chat-context-delete-marker/v3";

const HMAC_HEX_PATTERN = /^[0-9a-f]{64}$/;

type ChatContextAuthenticationState =
  | { keys: ReadonlyMap<string, Buffer>; error?: never }
  | { keys?: never; error: Error };

const CHAT_CONTEXT_AUTHENTICATION_STATE: ChatContextAuthenticationState = loadChatContextAuthenticationState();

export function assertChatContextAuthenticationKeyConfigured(): void {
  getChatContextAuthenticationKey(CHAT_CONTEXT_RECEIPT_HKDF_INFO);
  getChatContextAuthenticationKey(CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO);
}

export function signChatContextPayload(hkdfInfo: string, canonicalPayload: string): string {
  return createHmac("sha256", getChatContextAuthenticationKey(hkdfInfo)).update(canonicalPayload).digest("hex");
}

export function verifyChatContextPayloadAuthentication(
  hkdfInfo: string,
  canonicalPayload: string,
  providedHex: string,
): boolean {
  if (!HMAC_HEX_PATTERN.test(providedHex)) return false;
  const expected = Buffer.from(signChatContextPayload(hkdfInfo, canonicalPayload), "hex");
  const provided = Buffer.from(providedHex, "hex");
  return provided.byteLength === expected.byteLength && timingSafeEqual(provided, expected);
}

function loadChatContextAuthenticationState(): ChatContextAuthenticationState {
  try {
    const keyMaterial = getSomicSecretEncryptionKeyStartupMaterial();
    return {
      keys: new Map([
        [
          CHAT_CONTEXT_RECEIPT_HKDF_INFO,
          deriveSomicSecretSubkeyFromKeyMaterial(keyMaterial, CHAT_CONTEXT_RECEIPT_HKDF_INFO),
        ],
        [
          CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO,
          deriveSomicSecretSubkeyFromKeyMaterial(keyMaterial, CHAT_CONTEXT_DELETE_MARKER_HKDF_INFO),
        ],
      ]),
    };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}

function getChatContextAuthenticationKey(hkdfInfo: string): Buffer {
  if (CHAT_CONTEXT_AUTHENTICATION_STATE.error) throw CHAT_CONTEXT_AUTHENTICATION_STATE.error;
  const key = CHAT_CONTEXT_AUTHENTICATION_STATE.keys.get(hkdfInfo);
  if (!key) throw new Error("unknown chat context authentication domain");
  return key;
}
