/**
 * Test-only OIDC signer: a real RS256 key pair, its published JWKS, and a signer for ID tokens,
 * so verification tests exercise the real WebCrypto path instead of a stubbed check.
 */

export interface OidcTestSigner {
  kid: string;
  /** The JWKS document a provider would publish for this key. */
  jwks: { keys: Record<string, unknown>[] };
  /** A signed compact JWT; `header` overrides merge over `{alg: "RS256", kid}`. */
  sign(claims: Record<string, unknown>, header?: Record<string, unknown>): Promise<string>;
}

function segment(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export async function createOidcTestSigner(kid = `kid-${crypto.randomUUID()}`): Promise<OidcTestSigner> {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    kid,
    jwks: { keys: [{ kty: "RSA", kid, use: "sig", alg: "RS256", n: publicJwk.n, e: publicJwk.e }] },
    async sign(claims, header = {}) {
      const signingInput = `${segment({ alg: "RS256", kid, typ: "JWT", ...header })}.${segment(claims)}`;
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        pair.privateKey,
        new TextEncoder().encode(signingInput),
      );
      return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
    },
  };
}
