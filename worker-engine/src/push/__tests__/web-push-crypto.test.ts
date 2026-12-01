import { describe, expect, test } from "bun:test";
import { createDecipheriv, createECDH, createHmac, createPublicKey, verify } from "node:crypto";
import { instanceDefaults } from "@/shared/instance-defaults.ts";
import {
  base64UrlDecode,
  buildPushTopic,
  createVapidAuthorization,
  defaultVapidSubject,
  encryptWebPushPayload,
  hashPushEndpoint,
  importWebPushEcdhKeyPair,
} from "../web-push-crypto.ts";

const RFC_PLAINTEXT = "When I grow up, I want to be a watermelon";
const RFC_AS_PUBLIC = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZI" + "IgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const RFC_AS_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
const RFC_UA_PUBLIC = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx" + "aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const RFC_UA_PRIVATE = "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94";
const RFC_SALT = "DGv6ra1nlYgDCS1FRnbzlw";
const RFC_AUTH = "BTBZMqHH6r4Tts7J_aSIgg"; // gitleaks:allow — published RFC 8291 test vector
const RFC_BODY =
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
  "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
  "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

describe("RFC 8291 Web Push encryption", () => {
  test("matches every Appendix A load-bearing byte and the corrected 144-byte body", async () => {
    const ephemeralKeyPair = await importWebPushEcdhKeyPair(RFC_AS_PUBLIC, RFC_AS_PRIVATE);
    const result = await encryptWebPushPayload({
      payload: RFC_PLAINTEXT,
      uaPublicKey: RFC_UA_PUBLIC,
      authSecret: RFC_AUTH,
      salt: base64UrlDecode(RFC_SALT),
      ephemeralKeyPair,
    });

    expect(b64(result.ecdhSecret)).toBe("kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs");
    expect(b64(result.ikm)).toBe("S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg");
    expect(b64(result.cek)).toBe("oIhVW04MRdy2XN9CiKLxTg");
    expect(b64(result.nonce)).toBe("4h_95klXJ5E_qnoN");
    expect(b64(result.header)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg" +
        "Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    );
    expect(b64(result.ciphertext)).toBe(
      "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
    );
    // RFC Editor Errata 5230 corrects Section 5's Content-Length from 145
    // to 144. The published Appendix A bytes below are the authority.
    expect(result.body).toHaveLength(144);
    expect(b64(result.body)).toBe(RFC_BODY);
  });

  test("round-trips independently and enforces the exact UTF-8 payload boundary", async () => {
    const result = await encryptWebPushPayload({
      payload: "hello 🔐",
      uaPublicKey: RFC_UA_PUBLIC,
      authSecret: RFC_AUTH,
      salt: new Uint8Array(16).fill(7),
      ephemeralKeyPair: await importWebPushEcdhKeyPair(RFC_AS_PUBLIC, RFC_AS_PRIVATE),
    });
    const receiver = createECDH("prime256v1");
    receiver.setPrivateKey(base64UrlDecode(RFC_UA_PRIVATE));
    const independentSecret = receiver.computeSecret(result.ephemeralPublicKey);
    const independentKeyPrk = hmac(base64UrlDecode(RFC_AUTH), independentSecret);
    const independentIkm = hmac(
      independentKeyPrk,
      Buffer.concat([
        Buffer.from("WebPush: info\0"),
        base64UrlDecode(RFC_UA_PUBLIC),
        result.ephemeralPublicKey,
        Buffer.from([1]),
      ]),
    );
    const independentPrk = hmac(new Uint8Array(16).fill(7), independentIkm);
    const independentCek = hmac(
      independentPrk,
      Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])]),
    ).subarray(0, 16);
    const independentNonce = hmac(
      independentPrk,
      Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])]),
    ).subarray(0, 12);
    expect(independentSecret).toEqual(Buffer.from(result.ecdhSecret));
    expect(independentIkm).toEqual(Buffer.from(result.ikm));
    expect(independentCek).toEqual(Buffer.from(result.cek));
    expect(independentNonce).toEqual(Buffer.from(result.nonce));
    const decipher = createDecipheriv("aes-128-gcm", independentCek, independentNonce, {
      authTagLength: 16,
    });
    const encrypted = result.ciphertext.subarray(0, -16);
    decipher.setAuthTag(result.ciphertext.subarray(-16));
    const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    expect(plaintext.at(-1)).toBe(0x02);
    expect(plaintext.subarray(0, -1).toString()).toBe("hello 🔐");

    await expect(
      encryptWebPushPayload({
        payload: "a".repeat(3993),
        uaPublicKey: RFC_UA_PUBLIC,
        authSecret: RFC_AUTH,
        salt: new Uint8Array(16),
        ephemeralKeyPair: await importWebPushEcdhKeyPair(RFC_AS_PUBLIC, RFC_AS_PRIVATE),
      }),
    ).resolves.toMatchObject({ body: expect.any(Uint8Array) });
    await expect(
      encryptWebPushPayload({
        payload: "a".repeat(3994),
        uaPublicKey: RFC_UA_PUBLIC,
        authSecret: RFC_AUTH,
      }),
    ).rejects.toThrow("3993 UTF-8 bytes");
  });

  test("rejects malformed and off-curve subscription keys", async () => {
    for (const key of ["not-base64url!", Buffer.alloc(65, 4).toString("base64url")]) {
      await expect(
        encryptWebPushPayload({ payload: "safe", uaPublicKey: key, authSecret: RFC_AUTH }),
      ).rejects.toThrow();
    }
  });
});

describe("RFC 8292 VAPID and privacy-safe hashes", () => {
  test("the VAPID subject is the instance contact, else its public app origin", () => {
    expect(defaultVapidSubject({ PUBLIC_APP_URL: "https://studio.example.test" })).toBe(
      instanceDefaults.vapidSubject || "https://studio.example.test",
    );
  });

  test("creates an origin-bound 12-hour ES256 JWT with a raw 64-byte signature", async () => {
    const nowSeconds = 1_700_000_000;
    const auth = await createVapidAuthorization({
      endpoint: "https://fcm.googleapis.com/send/fake-capability",
      publicKey: RFC_AS_PUBLIC,
      privateKey: RFC_AS_PRIVATE,
      nowSeconds,
    });
    const [encodedHeader, encodedClaims, encodedSignature] = auth.jwt.split(".");
    if (!encodedHeader || !encodedClaims || !encodedSignature) throw new Error("expected three JWT segments");
    expect(JSON.parse(base64UrlDecode(encodedHeader).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(base64UrlDecode(encodedClaims).toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: nowSeconds + 12 * 60 * 60,
      sub: defaultVapidSubject(),
    });
    expect(base64UrlDecode(encodedSignature)).toHaveLength(64);
    const rawPublic = base64UrlDecode(RFC_AS_PUBLIC);
    const publicKey = createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: rawPublic.subarray(1, 33).toString("base64url"),
        y: rawPublic.subarray(33).toString("base64url"),
      },
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${encodedHeader}.${encodedClaims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        base64UrlDecode(encodedSignature),
      ),
    ).toBe(true);
    expect(auth.header).toBe(`vapid t=${auth.jwt}, k=${RFC_AS_PUBLIC}`);

    const otherOrigin = await createVapidAuthorization({
      endpoint: "https://web.push.apple.com/fake-capability",
      publicKey: RFC_AS_PUBLIC,
      privateKey: RFC_AS_PRIVATE,
      nowSeconds,
    });
    const otherClaims = otherOrigin.jwt.split(".")[1];
    if (!otherClaims) throw new Error("expected VAPID claims");
    expect(JSON.parse(base64UrlDecode(otherClaims).toString()).aud).toBe("https://web.push.apple.com");
    expect(otherOrigin.jwt).not.toBe(auth.jwt);
  });

  test("domain-separates endpoint hashes and emits a 32-character URL-safe Topic", async () => {
    const endpoint = "https://fcm.googleapis.com/send/fake-capability";
    expect(await hashPushEndpoint(endpoint)).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashPushEndpoint(endpoint)).not.toBe(await hashPushEndpoint(` ${endpoint}`));
    const topic = await buildPushTopic("11111111-1111-4111-8111-111111111111");
    expect(topic).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(topic).not.toContain("11111111");
  });
});
