import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { decodeSomicSecretEncryptionKey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import { isPaddedBase64 } from "@/shared/base64.ts";
import {
  CUSTOM_PROXY_TOKEN_MAX_LENGTH,
  CUSTOM_PROXY_TOKEN_MIN_LENGTH,
  type ProviderSubscriptionProvider,
} from "./provider-subscription-contract.ts";

export const PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION = 1;
export const PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES = 256 * 1_024;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const WIRE_PREFIX = "v1";
const MAX_CIPHERTEXT_WIRE_CHARS = (PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES + IV_BYTES + TAG_BYTES) * 2;
const CLAUDE_SETUP_TOKEN_PREFIX = "sk-ant-oat01-";
const CLAUDE_SETUP_TOKEN_MAX_CHARS = 4_096;
const CODEX_TOKEN_MAX_CHARS = 128 * 1_024;
const CODEX_ACCOUNT_ID_MAX_CHARS = 512;
const CODEX_LAST_REFRESH_MAX_CHARS = 64;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLAUDE_SETUP_TOKEN_PATTERN = /^sk-ant-oat01-[A-Za-z0-9_-]+$/;
const RFC3339_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export type ProviderSubscriptionCredentialBinding = {
  userId: string;
  accountId: string;
  provider: ProviderSubscriptionProvider;
  authEpoch: string;
  envelopeVersion: number;
};

export type ClaudeSubscriptionCredentialBundle = {
  bundle_version: 1;
  provider: "claude";
  setup_token: string;
};

export type CodexChatGptAuthJson = {
  auth_mode: "chatgpt";
  OPENAI_API_KEY: null;
  tokens: {
    id_token: string;
    access_token: string;
    refresh_token: string;
    account_id: string;
  };
  last_refresh: string;
};

export type CodexSubscriptionCredentialBundle = {
  bundle_version: 1;
  provider: "codex";
  auth_json: CodexChatGptAuthJson;
};

/** A user-owned proxy endpoint token; the base URL is non-secret account metadata, not part of the bundle. */
export type CustomProxyCredentialBundle = {
  bundle_version: 1;
  provider: ProviderSubscriptionProvider;
  kind: "custom_proxy";
  token: string;
};

/** Bundles the file-materializing personal-account path understands. */
export type ProviderSubscriptionCredentialBundle =
  | ClaudeSubscriptionCredentialBundle
  | CodexSubscriptionCredentialBundle;

/** Every bundle the vault can hold; consumers narrow on `kind` before treating one as a subscription. */
export type ProviderCredentialBundle = ProviderSubscriptionCredentialBundle | CustomProxyCredentialBundle;

/** Printable ASCII without whitespace: exactly what fits in one `Authorization: Bearer` header value. */
const CUSTOM_PROXY_TOKEN_PATTERN = /^[\x21-\x7E]+$/;

export class ProviderSubscriptionCredentialValidationError extends Error {
  constructor() {
    super("Invalid provider subscription credential");
    this.name = "ProviderSubscriptionCredentialValidationError";
  }
}

function invalidCredential(): never {
  throw new ProviderSubscriptionCredentialValidationError();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactlyKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  const keys = Object.keys(value);
  return required.every((key) => Object.hasOwn(value, key)) && keys.every((key) => allowed.has(key));
}

function boundedString(value: unknown, minimum: number, maximum: number): value is string {
  return typeof value === "string" && value.length >= minimum && value.length <= maximum;
}

function boundedOpaqueToken(value: unknown): value is string {
  return boundedString(value, 16, CODEX_TOKEN_MAX_CHARS) && /^[\x21-\x7E]+$/.test(value);
}

function parseJwtAccountId(idToken: string): string {
  const parts = idToken.split(".");
  const [headerPart, payloadPart, signaturePart] = parts;
  if (
    parts.length !== 3 ||
    !headerPart ||
    !payloadPart ||
    !signaturePart ||
    parts.some((part) => !BASE64URL_PATTERN.test(part))
  ) {
    return invalidCredential();
  }

  try {
    const header = JSON.parse(Buffer.from(headerPart, "base64url").toString("utf8")) as unknown;
    const payload = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as unknown;
    if (
      !isRecord(header) ||
      !boundedString(header.alg, 1, 32) ||
      !isRecord(payload) ||
      payload.iss !== "https://auth.openai.com"
    ) {
      return invalidCredential();
    }
    const authClaims = payload["https://api.openai.com/auth"];
    if (!isRecord(authClaims) || !boundedString(authClaims.chatgpt_account_id, 1, CODEX_ACCOUNT_ID_MAX_CHARS)) {
      return invalidCredential();
    }
    return authClaims.chatgpt_account_id;
  } catch {
    return invalidCredential();
  }
}

export function parseClaudeSetupToken(input: unknown): ClaudeSubscriptionCredentialBundle {
  if (!isRecord(input) || !hasExactlyKeys(input, ["setup_token"]) || typeof input.setup_token !== "string") {
    return invalidCredential();
  }
  const setupToken = input.setup_token.trim();
  if (
    !CLAUDE_SETUP_TOKEN_PATTERN.test(setupToken) ||
    setupToken.length < CLAUDE_SETUP_TOKEN_PREFIX.length + 16 ||
    setupToken.length > CLAUDE_SETUP_TOKEN_MAX_CHARS
  ) {
    return invalidCredential();
  }
  return {
    bundle_version: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
    provider: "claude",
    setup_token: setupToken,
  };
}

export function parseCodexAuthJson(input: unknown): CodexChatGptAuthJson {
  const nullableForeignAuthFields = ["agent_identity", "personal_access_token", "bedrock_api_key"] as const;
  if (
    !isRecord(input) ||
    !hasExactlyKeys(input, ["auth_mode", "OPENAI_API_KEY", "tokens", "last_refresh"], nullableForeignAuthFields) ||
    input.auth_mode !== "chatgpt" ||
    input.OPENAI_API_KEY !== null ||
    nullableForeignAuthFields.some((field) => Object.hasOwn(input, field) && input[field] !== null) ||
    !isRecord(input.tokens) ||
    !hasExactlyKeys(input.tokens, ["id_token", "access_token", "refresh_token", "account_id"])
  ) {
    return invalidCredential();
  }

  const {
    id_token: idToken,
    access_token: accessToken,
    refresh_token: refreshToken,
    account_id: accountId,
  } = input.tokens;
  if (
    !boundedOpaqueToken(idToken) ||
    !boundedOpaqueToken(accessToken) ||
    !boundedOpaqueToken(refreshToken) ||
    !boundedString(accountId, 1, CODEX_ACCOUNT_ID_MAX_CHARS) ||
    parseJwtAccountId(idToken) !== accountId ||
    !boundedString(input.last_refresh, 1, CODEX_LAST_REFRESH_MAX_CHARS) ||
    !RFC3339_PATTERN.test(input.last_refresh) ||
    !Number.isFinite(Date.parse(input.last_refresh))
  ) {
    return invalidCredential();
  }

  const parsed: CodexChatGptAuthJson = {
    auth_mode: "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: idToken,
      access_token: accessToken,
      refresh_token: refreshToken,
      account_id: accountId,
    },
    last_refresh: input.last_refresh,
  };
  if (Buffer.byteLength(JSON.stringify(parsed), "utf8") > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
    return invalidCredential();
  }
  return parsed;
}

export function assertCodexCredentialIdentityUnchanged(previous: unknown, next: unknown): void {
  const previousAuth = parseCodexAuthJson(previous);
  const nextAuth = parseCodexAuthJson(next);
  if (previousAuth.tokens.account_id !== nextAuth.tokens.account_id) {
    invalidCredential();
  }
}

export function parseCustomProxyToken(
  provider: ProviderSubscriptionProvider,
  input: unknown,
): CustomProxyCredentialBundle {
  if (!isRecord(input) || !hasExactlyKeys(input, ["token"]) || typeof input.token !== "string") {
    return invalidCredential();
  }
  const token = input.token;
  if (
    token.length < CUSTOM_PROXY_TOKEN_MIN_LENGTH ||
    token.length > CUSTOM_PROXY_TOKEN_MAX_LENGTH ||
    !CUSTOM_PROXY_TOKEN_PATTERN.test(token)
  ) {
    return invalidCredential();
  }
  return { bundle_version: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION, provider, kind: "custom_proxy", token };
}

export function parseProviderSubscriptionCredentialBundle(
  provider: ProviderSubscriptionProvider,
  input: unknown,
): ProviderCredentialBundle {
  if (!isRecord(input)) return invalidCredential();

  if (input.kind === "custom_proxy") {
    if (
      !hasExactlyKeys(input, ["bundle_version", "provider", "kind", "token"]) ||
      input.bundle_version !== PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION ||
      input.provider !== provider
    ) {
      return invalidCredential();
    }
    return parseCustomProxyToken(provider, { token: input.token });
  }

  if (provider === "claude") {
    if (
      !hasExactlyKeys(input, ["bundle_version", "provider", "setup_token"]) ||
      input.bundle_version !== PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION ||
      input.provider !== "claude"
    ) {
      return invalidCredential();
    }
    const parsed = parseClaudeSetupToken({ setup_token: input.setup_token });
    return parsed;
  }

  if (provider !== "codex") return invalidCredential();
  if (
    !hasExactlyKeys(input, ["bundle_version", "provider", "auth_json"]) ||
    input.bundle_version !== PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION ||
    input.provider !== "codex"
  ) {
    return invalidCredential();
  }
  return {
    bundle_version: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
    provider: "codex",
    auth_json: parseCodexAuthJson(input.auth_json),
  };
}

export async function readCodexAuthJsonFile(path: string): Promise<CodexChatGptAuthJson> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
      return invalidCredential();
    }
    const raw = await file.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(raw, "utf8") > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
      return invalidCredential();
    }
    return parseCodexAuthJson(JSON.parse(raw) as unknown);
  } catch (error) {
    if (error instanceof ProviderSubscriptionCredentialValidationError) {
      throw error;
    }
    return invalidCredential();
  } finally {
    await file?.close();
  }
}

function validateBinding(binding: ProviderSubscriptionCredentialBinding): void {
  if (
    !UUID_PATTERN.test(binding.userId) ||
    !UUID_PATTERN.test(binding.accountId) ||
    !UUID_PATTERN.test(binding.authEpoch) ||
    (binding.provider !== "claude" && binding.provider !== "codex") ||
    binding.envelopeVersion !== PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION
  ) {
    throw new Error("Invalid provider subscription credential binding");
  }
}

export function providerSubscriptionCredentialAad(binding: ProviderSubscriptionCredentialBinding): Buffer {
  validateBinding(binding);
  return Buffer.from(
    [binding.userId, binding.accountId, binding.provider, binding.authEpoch, String(binding.envelopeVersion)].join("|"),
    "utf8",
  );
}

function decodeEncryptionKey(): Buffer {
  try {
    return decodeSomicSecretEncryptionKey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim());
  } catch {
    throw new Error("Provider subscription encryption is not configured");
  }
}

export function isProviderSubscriptionCryptoConfigured(): boolean {
  try {
    decodeEncryptionKey();
    return true;
  } catch {
    return false;
  }
}

function canonicalBundle(provider: ProviderSubscriptionProvider, input: unknown): ProviderCredentialBundle {
  if (isRecord(input) && Object.hasOwn(input, "bundle_version")) {
    return parseProviderSubscriptionCredentialBundle(provider, input);
  }
  if (provider === "claude") return parseClaudeSetupToken(input);
  return {
    bundle_version: PROVIDER_SUBSCRIPTION_ENVELOPE_VERSION,
    provider: "codex",
    auth_json: parseCodexAuthJson(input),
  };
}

export function encryptProviderSubscriptionCredentials(
  binding: ProviderSubscriptionCredentialBinding,
  input: unknown,
): string {
  const aad = providerSubscriptionCredentialAad(binding);
  const plaintext = JSON.stringify(canonicalBundle(binding.provider, input));
  if (Buffer.byteLength(plaintext, "utf8") > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
    return invalidCredential();
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", decodeEncryptionKey(), iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [WIRE_PREFIX, iv.toString("base64"), encrypted.toString("base64"), tag.toString("base64")].join(":");
}

function decodeBase64(value: string, expectedBytes?: number): Buffer {
  if (!value || !isPaddedBase64(value)) {
    throw new Error("invalid encoding");
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value || (expectedBytes !== undefined && decoded.byteLength !== expectedBytes)) {
    throw new Error("invalid encoding");
  }
  return decoded;
}

export function decryptProviderSubscriptionCredentials(
  binding: ProviderSubscriptionCredentialBinding,
  ciphertext: string,
): ProviderCredentialBundle {
  try {
    if (typeof ciphertext !== "string" || ciphertext.length > MAX_CIPHERTEXT_WIRE_CHARS) {
      throw new Error("invalid ciphertext");
    }
    const [prefix, ivBase64, encryptedBase64, tagBase64, extra] = ciphertext.split(":");
    if (prefix !== WIRE_PREFIX || !ivBase64 || !encryptedBase64 || !tagBase64 || extra !== undefined) {
      throw new Error("invalid ciphertext");
    }
    const aad = providerSubscriptionCredentialAad(binding);
    const iv = decodeBase64(ivBase64, IV_BYTES);
    const encrypted = decodeBase64(encryptedBase64);
    const tag = decodeBase64(tagBase64, TAG_BYTES);
    if (encrypted.byteLength <= 0 || encrypted.byteLength > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
      throw new Error("invalid ciphertext");
    }
    const decipher = createDecipheriv("aes-256-gcm", decodeEncryptionKey(), iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    if (plaintext.byteLength <= 0 || plaintext.byteLength > PROVIDER_SUBSCRIPTION_CREDENTIAL_MAX_BYTES) {
      throw new Error("invalid plaintext");
    }
    return parseProviderSubscriptionCredentialBundle(
      binding.provider,
      JSON.parse(plaintext.toString("utf8")) as unknown,
    );
  } catch {
    throw new Error("Could not open provider subscription credential");
  }
}
