/**
 * Keys and tickets the worker uses to talk to a project VM's browser host.
 *
 * The host key `K` is an HKDF subkey of the worker's secret key material
 * (`SOMIC_SECRET_ENC_KEY`, the same material `api/lib/gallery-preview-token.ts`
 * derives from) under a purpose label bound to the VM and the host's start:
 * `browser-host-v1:<sandboxName>:<hostSessionId>`. Every host (re)start draws a
 * new `hostSessionId`, so restarting the host invalidates every ticket minted
 * before. `K` reaches the VM only in the environment of the root host command;
 * `SANDBOX_TOKEN_SECRET` is never involved, so a VM can never forge broker tokens.
 */
import {
  deriveSomicSecretSubkeyFromKeyMaterial,
  getSomicSecretEncryptionKeyStartupMaterial,
} from "@/secrets/key-material.ts";
import { type BrowserTicketOp, encodeBrowserTicket } from "./ticket-format.ts";

const BROWSER_HOST_KEY_LABEL = "browser-host-v1";

/** `K` for one host start, from explicit key material (tests) or the worker's startup material. */
export function deriveBrowserHostKey(
  sandboxName: string,
  hostSessionId: string,
  keyMaterial: Uint8Array = getSomicSecretEncryptionKeyStartupMaterial(),
): Buffer {
  return deriveSomicSecretSubkeyFromKeyMaterial(
    keyMaterial,
    `${BROWSER_HOST_KEY_LABEL}:${sandboxName}:${hostSessionId}`,
  );
}

/** The key as the host receives it in `BROWSER_HOST_KEY`. */
export function encodeBrowserHostKey(key: Uint8Array): string {
  return Buffer.from(key).toString("base64url");
}

export interface BrowserTicketMinter {
  mint(input: { op: BrowserTicketOp; userId: string | null; tabId?: string }): string;
}

/** Mints tickets for one host start of one project's VM. */
export function browserTicketMinter(input: {
  key: Uint8Array;
  projectId: string;
  now?: () => number;
}): BrowserTicketMinter {
  const now = input.now ?? Date.now;
  return {
    mint: (ticket) => encodeBrowserTicket(input.key, { ...ticket, projectId: input.projectId }, now()),
  };
}
