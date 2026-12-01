import { createECDH, ECDH } from "node:crypto";

export const DEFAULT_PUSH_MAX_PER_USER_PER_HOUR = 10;
export const MAX_PUSH_MAX_PER_USER_PER_HOUR = 100;

export class RedactedWebPushPrivateKey {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  value(): string {
    return this.#value;
  }

  toJSON(): "[redacted]" {
    return "[redacted]";
  }
}

export interface WebPushConfig {
  enabled: boolean;
  publicKey: string | null;
  privateKey: RedactedWebPushPrivateKey | null;
  maxPerUserPerHour: number;
}

function canonicalBase64Url(value: string | undefined, name: string, expectedBytes: number): Buffer {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`${name} must be canonical unpadded base64url`);
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength !== expectedBytes || decoded.toString("base64url") !== value) {
    throw new Error(`${name} must decode to exactly ${expectedBytes} bytes`);
  }
  return decoded;
}

function parseHourlyCap(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PUSH_MAX_PER_USER_PER_HOUR;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error("PUSH_MAX_PER_USER_PER_HOUR must be a strict positive integer");
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_PUSH_MAX_PER_USER_PER_HOUR) {
    throw new Error(`PUSH_MAX_PER_USER_PER_HOUR must be at most ${MAX_PUSH_MAX_PER_USER_PER_HOUR}`);
  }
  return parsed;
}

export function loadWebPushConfigFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): WebPushConfig {
  const maxPerUserPerHour = parseHourlyCap(env.PUSH_MAX_PER_USER_PER_HOUR);
  if (env.PUSH_NOTIFICATIONS_ENABLED !== "true") {
    return { enabled: false, publicKey: null, privateKey: null, maxPerUserPerHour };
  }

  const publicKeyValue = env.VAPID_PUBLIC_KEY;
  const privateKeyValue = env.VAPID_PRIVATE_KEY;
  if (!publicKeyValue) throw new Error("VAPID_PUBLIC_KEY must be canonical unpadded base64url");
  if (!privateKeyValue) throw new Error("VAPID_PRIVATE_KEY must be canonical unpadded base64url");
  const publicKey = canonicalBase64Url(publicKeyValue, "VAPID_PUBLIC_KEY", 65);
  if (publicKey[0] !== 0x04) throw new Error("VAPID_PUBLIC_KEY must be an uncompressed P-256 point");
  let normalizedPublic: Buffer;
  try {
    normalizedPublic = Buffer.from(ECDH.convertKey(publicKey, "prime256v1", undefined, undefined, "uncompressed"));
  } catch {
    throw new Error("VAPID_PUBLIC_KEY must be a valid P-256 point");
  }
  const privateKey = canonicalBase64Url(privateKeyValue, "VAPID_PRIVATE_KEY", 32);
  const ecdh = createECDH("prime256v1");
  try {
    ecdh.setPrivateKey(privateKey);
  } catch {
    throw new Error("VAPID_PRIVATE_KEY must be a valid P-256 scalar");
  }
  if (!ecdh.getPublicKey(undefined, "uncompressed").equals(normalizedPublic)) {
    throw new Error("VAPID key pair does not match");
  }

  return {
    enabled: true,
    publicKey: publicKeyValue,
    privateKey: new RedactedWebPushPrivateKey(privateKeyValue),
    maxPerUserPerHour,
  };
}
