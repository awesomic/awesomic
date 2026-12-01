import { describe, expect, test } from "bun:test";
import {
  createTurnSecretMask,
  maskDeepWithActiveTurnSecrets,
  maskWithActiveTurnSecrets,
  REDACTED_KEYCHAIN_VALUE,
  registerActiveTurnSecretMask,
} from "../turn-secret-mask.ts";

const KEY = "fake-keychain-value-0123456789";
const TOKEN = "gho_fakeTokenValue0123456789abcdef";
const GIT_LABEL = "[REDACTED GITHUB TOKEN]";

function turnMask() {
  return createTurnSecretMask([
    { value: TOKEN, replacement: GIT_LABEL },
    { value: KEY, replacement: REDACTED_KEYCHAIN_VALUE },
  ]);
}

describe("createTurnSecretMask", () => {
  test("masks each value with its own label, including encoded forms", () => {
    const mask = turnMask();
    const text = `git ${TOKEN} key ${KEY} b64 ${Buffer.from(KEY).toString("base64")}`;
    expect(mask.mask(text)).toBe(`git ${GIT_LABEL} key ${REDACTED_KEYCHAIN_VALUE} b64 ${REDACTED_KEYCHAIN_VALUE}`);
  });

  test("maskDeep reaches nested values and keys", () => {
    const masked = turnMask().maskDeep({ input: { value: KEY, [KEY]: [TOKEN] } });
    expect(JSON.stringify(masked)).not.toContain(KEY);
    expect(JSON.stringify(masked)).not.toContain(TOKEN);
  });

  test("a value split across stream chunks never shows, even in pieces", () => {
    const stream = turnMask().stream();
    const half = Math.floor(KEY.length / 2);
    const out = [stream.push(`a ${KEY.slice(0, half)}`), stream.push(`${KEY.slice(half)} b ${TOKEN} c`)];
    expect(out[0]).not.toContain(KEY.slice(0, 8));
    expect(out.join("")).toBe(`a ${REDACTED_KEYCHAIN_VALUE} b ${GIT_LABEL} c`);
  });

  test("maskError rewrites message, stack and cause in place, keeping the class", () => {
    class TypedError extends Error {}
    const error = new TypedError(`exit 1: KEY=${KEY}`, { cause: new Error(`inner ${TOKEN}`) });
    const masked = turnMask().maskError(error);
    expect(masked).toBe(error);
    expect(masked).toBeInstanceOf(TypedError);
    expect(masked.message).toBe(`exit 1: KEY=${REDACTED_KEYCHAIN_VALUE}`);
    expect(String(masked.stack)).not.toContain(KEY);
    expect((masked.cause as Error).message).toBe(`inner ${GIT_LABEL}`);
  });

  test("with no secrets everything passes through", () => {
    const mask = createTurnSecretMask([]);
    expect(mask.mask("plain")).toBe("plain");
    expect(mask.stream().push("plain")).toBe("plain");
  });
});

describe("active turn masks", () => {
  test("apply while registered and stop after release", () => {
    expect(maskWithActiveTurnSecrets(KEY)).toBe(KEY);
    const release = registerActiveTurnSecretMask(turnMask());
    expect(maskWithActiveTurnSecrets(`x ${KEY}`)).toBe(`x ${REDACTED_KEYCHAIN_VALUE}`);
    expect(JSON.stringify(maskDeepWithActiveTurnSecrets({ a: [TOKEN] }))).not.toContain(TOKEN);
    release();
    expect(maskWithActiveTurnSecrets(KEY)).toBe(KEY);
  });
});
