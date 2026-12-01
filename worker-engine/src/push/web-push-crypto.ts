import { parsePublicAppUrl } from "@/shared/config.ts";
import { instanceDefaults } from "@/shared/instance-defaults.ts";

const textEncoder = new TextEncoder();

export const WEB_PUSH_MAX_PLAINTEXT_BYTES = 3993;
export const WEB_PUSH_RECORD_SIZE = 4096;
const WEB_PUSH_INFO = textEncoder.encode("WebPush: info\0");
const CEK_INFO = textEncoder.encode("Content-Encoding: aes128gcm\0");
const NONCE_INFO = textEncoder.encode("Content-Encoding: nonce\0");
const ENDPOINT_HASH_DOMAIN = textEncoder.encode("awesomic:web-push:endpoint:v1\0");
const TOPIC_HASH_DOMAIN = textEncoder.encode("awesomic:web-push:topic:v1\0");

export interface WebPushEcdhKeyPair {
  privateKey: CryptoKey;
  publicKey: Uint8Array;
}

export interface WebPushEncryptionResult {
  body: Uint8Array;
  header: Uint8Array;
  ciphertext: Uint8Array;
  ecdhSecret: Uint8Array;
  ikm: Uint8Array;
  cek: Uint8Array;
  nonce: Uint8Array;
  ephemeralPublicKey: Uint8Array;
}

export function base64UrlDecode(value: string, expectedBytes?: number): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("value must be canonical unpadded base64url");
  const decoded = Buffer.from(value, "base64url");
  if (
    decoded.toString("base64url") !== value ||
    (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)
  ) {
    throw new Error("value has an invalid canonical base64url length");
  }
  return decoded;
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function p256Jwk(publicKey: Uint8Array, privateKey?: Uint8Array): JsonWebKey {
  if (publicKey.byteLength !== 65 || publicKey[0] !== 0x04) {
    throw new Error("P-256 public key must be a 65-byte uncompressed point");
  }
  return {
    kty: "EC",
    crv: "P-256",
    x: Buffer.from(publicKey.subarray(1, 33)).toString("base64url"),
    y: Buffer.from(publicKey.subarray(33, 65)).toString("base64url"),
    ...(privateKey ? { d: Buffer.from(privateKey).toString("base64url") } : {}),
    ext: true,
  };
}

export async function importWebPushEcdhKeyPair(
  publicKeyBase64Url: string,
  privateKeyBase64Url: string,
): Promise<WebPushEcdhKeyPair> {
  const publicKey = base64UrlDecode(publicKeyBase64Url, 65);
  const privateBytes = base64UrlDecode(privateKeyBase64Url, 32);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { ...p256Jwk(publicKey, privateBytes), key_ops: ["deriveBits"] },
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  return { privateKey, publicKey };
}

async function generateWebPushEcdhKeyPair(): Promise<WebPushEcdhKeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
  };
}

async function hmacSha256(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", arrayBuffer(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, arrayBuffer(data)));
}

async function hkdfExpandOne(prk: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  return (await hmacSha256(prk, concatBytes(info, Uint8Array.of(1)))).subarray(0, length);
}

function buildAes128GcmHeader(salt: Uint8Array, ephemeralPublicKey: Uint8Array): Uint8Array {
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, WEB_PUSH_RECORD_SIZE, false);
  return concatBytes(salt, recordSize, Uint8Array.of(ephemeralPublicKey.byteLength), ephemeralPublicKey);
}

export async function encryptWebPushPayload(input: {
  payload: string;
  uaPublicKey: string;
  authSecret: string;
  salt?: Uint8Array;
  ephemeralKeyPair?: WebPushEcdhKeyPair;
}): Promise<WebPushEncryptionResult> {
  const payload = textEncoder.encode(input.payload);
  if (payload.byteLength > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
    throw new Error(`Web Push payload must be at most ${WEB_PUSH_MAX_PLAINTEXT_BYTES} UTF-8 bytes`);
  }

  const uaPublicBytes = base64UrlDecode(input.uaPublicKey, 65);
  if (uaPublicBytes[0] !== 0x04) throw new Error("subscription key must be an uncompressed P-256 point");
  const authSecret = base64UrlDecode(input.authSecret, 16);
  const uaPublicKey = await crypto.subtle.importKey(
    "raw",
    arrayBuffer(uaPublicBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = input.ephemeralKeyPair ?? (await generateWebPushEcdhKeyPair());
  if (ephemeral.publicKey.byteLength !== 65 || ephemeral.publicKey[0] !== 0x04) {
    throw new Error("ephemeral key must be an uncompressed P-256 point");
  }
  const salt = input.salt ? new Uint8Array(input.salt) : crypto.getRandomValues(new Uint8Array(16));
  if (salt.byteLength !== 16) throw new Error("Web Push salt must be 16 bytes");

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: uaPublicKey }, ephemeral.privateKey, 256),
  );
  const keyPrk = await hmacSha256(authSecret, ecdhSecret);
  const ikm = await hkdfExpandOne(keyPrk, concatBytes(WEB_PUSH_INFO, uaPublicBytes, ephemeral.publicKey), 32);
  const prk = await hmacSha256(salt, ikm);
  const cek = await hkdfExpandOne(prk, CEK_INFO, 16);
  const nonce = await hkdfExpandOne(prk, NONCE_INFO, 12);
  const aesKey = await crypto.subtle.importKey("raw", arrayBuffer(cek), "AES-GCM", false, ["encrypt"]);
  const record = concatBytes(payload, Uint8Array.of(2));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: arrayBuffer(nonce), tagLength: 128 },
      aesKey,
      arrayBuffer(record),
    ),
  );
  const header = buildAes128GcmHeader(salt, ephemeral.publicKey);
  return {
    body: concatBytes(header, ciphertext),
    header,
    ciphertext,
    ecdhSecret,
    ikm,
    cek,
    nonce,
    ephemeralPublicKey: ephemeral.publicKey,
  };
}

/** RFC 8292 contact: the instance's VAPID subject, or its public app origin (HTTPS whenever push is on). */
export function defaultVapidSubject(env: Record<string, string | undefined> = process.env): string {
  return instanceDefaults.vapidSubject || parsePublicAppUrl(env.PUBLIC_APP_URL);
}

export async function createVapidAuthorization(input: {
  endpoint: string;
  publicKey: string;
  privateKey: string;
  nowSeconds?: number;
  /** VAPID `sub` claim; defaults to this instance's contact, else its `PUBLIC_APP_URL`. */
  subject?: string;
}): Promise<{ header: string; jwt: string }> {
  const publicKey = base64UrlDecode(input.publicKey, 65);
  const privateKey = base64UrlDecode(input.privateKey, 32);
  const endpoint = new URL(input.endpoint);
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(nowSeconds)) throw new Error("VAPID clock must be integer seconds");
  const encodedHeader = Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })).toString("base64url");
  const encodedClaims = Buffer.from(
    JSON.stringify({
      aud: endpoint.origin,
      exp: nowSeconds + 12 * 60 * 60,
      sub: input.subject ?? defaultVapidSubject(),
    }),
  ).toString("base64url");
  const signingInput = `${encodedHeader}.${encodedClaims}`;
  const signingKey = await crypto.subtle.importKey(
    "jwk",
    { ...p256Jwk(publicKey, privateKey), key_ops: ["sign"] },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      arrayBuffer(textEncoder.encode(signingInput)),
    ),
  );
  if (signature.byteLength !== 64) throw new Error("VAPID ES256 signature must be 64-byte r||s");
  const jwt = `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
  return { jwt, header: `vapid t=${jwt}, k=${input.publicKey}` };
}

async function sha256Domain(domain: Uint8Array, value: string): Promise<Uint8Array> {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", arrayBuffer(concatBytes(domain, textEncoder.encode(value)))),
  );
}

export async function hashPushEndpoint(endpoint: string): Promise<string> {
  return Buffer.from(await sha256Domain(ENDPOINT_HASH_DOMAIN, endpoint)).toString("hex");
}

export async function buildPushTopic(taskId: string): Promise<string> {
  return Buffer.from(await sha256Domain(TOPIC_HASH_DOMAIN, taskId))
    .toString("base64url")
    .slice(0, 32);
}
