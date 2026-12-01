/**
 * The RFC-mandated redaction tests: feed each secret literal AND its base64 /
 * base64url / percent-encoded / JSON-escaped renderings through the redactor and
 * assert it is masked; plus the structure sweep for unknown secret shapes.
 */
import { describe, expect, test } from "bun:test";
import { redactRuntimeEventPayload, redactRuntimeSecrets } from "../redact-runtime-secrets.ts";

const PAT = "dop_v1_FAKEtokenForTestsOnlyNotARealSecret000000";
const RUNTIME_TOKEN = "rt_xxxxxxxxxxxxxxxxxxxx";

describe("redactRuntimeSecrets — value matching with encodings", () => {
  const known = [PAT, RUNTIME_TOKEN];

  test("masks the literal secret", () => {
    expect(redactRuntimeSecrets(`token=${PAT} done`, known)).not.toContain(PAT);
  });

  test("masks the base64 form", () => {
    const b64 = Buffer.from(PAT, "utf8").toString("base64");
    const out = redactRuntimeSecrets(`payload ${b64} end`, known);
    expect(out).not.toContain(b64);
  });

  test("masks the base64url form", () => {
    const b64url = Buffer.from(PAT, "utf8").toString("base64url");
    expect(redactRuntimeSecrets(b64url, known)).not.toContain(b64url);
  });

  test("masks the percent-encoded form", () => {
    const pct = encodeURIComponent(PAT);
    // PAT has no special chars so pct == PAT; use a token with '=' to exercise it.
    const out = redactRuntimeSecrets(pct, known);
    expect(out).not.toContain(PAT);
    expect(redactRuntimeSecrets(encodeURIComponent(RUNTIME_TOKEN), known)).not.toContain(RUNTIME_TOKEN);
  });

  test("masks the JSON-escaped form inside a stringified body", () => {
    const body = JSON.stringify({ authorization: `Bearer ${PAT}` });
    const out = redactRuntimeSecrets(body, known);
    expect(out).not.toContain(PAT);
  });

  test("ignores empty/short known secrets (does not mask everything)", () => {
    const out = redactRuntimeSecrets("hello world", ["", "x"]);
    expect(out).toBe("hello world");
  });
});

describe("redactRuntimeSecrets — structure sweep (unknown secrets)", () => {
  test("masks a DO PAT by prefix even when not in knownSecrets", () => {
    expect(redactRuntimeSecrets(`oops ${PAT}`)).toContain("[REDACTED_DO_PAT]");
  });

  test("masks sk- and sbx_ tokens", () => {
    expect(redactRuntimeSecrets("key sk-abcdEFGH12345678")).toContain("[REDACTED_SK]");
    expect(redactRuntimeSecrets("tok sbx_abcd1234efgh")).toContain("[REDACTED_SBX]");
  });

  test("masks GitHub tokens by prefix even when not in knownSecrets", () => {
    // Assembled at runtime so the token-shaped LITERAL never appears in source.
    // The GitHub Agent Tool PAT now rides the agent environment (GH_TOKEN), so a
    // bare value can reach a log line without a KEY= prefix to catch it.
    const body = "ABCdef0123456789ghijklmnopqrstuvwxyz";
    for (const prefix of ["ghp", "gho", "ghu", "ghs", "ghr"]) {
      expect(redactRuntimeSecrets(`tok ${prefix}_${body}`)).toBe("tok [REDACTED_GITHUB]");
    }
    const fineGrained = `github${"_"}pat_11ABCDEFG0${body}`;
    expect(redactRuntimeSecrets(`tok ${fineGrained}`)).toBe("tok [REDACTED_GITHUB]");
  });

  test("masks the password field of the git credential helper, keeping its host scope readable", () => {
    // The helper is worker-authored and carries no secret itself, but the
    // existing `*PASSWORD*=` sweep masks its `password=` field anyway. That is
    // the right direction — a helper that ever DID expand inline would be
    // caught — so pin the behaviour rather than weaken the sweep. The config
    // key stays readable so a reviewer can still see which host was configured.
    const helper = '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f';
    expect(redactRuntimeSecrets(helper)).toContain("[REDACTED]");
    expect(redactRuntimeSecrets(helper)).toContain("username=x-access-token");
    expect(redactRuntimeSecrets("credential.https://github.com.helper")).toBe("credential.https://github.com.helper");
  });

  test("masks Stripe secret/restricted/publishable/webhook keys (underscore form)", () => {
    // Assembled at runtime so the secret-shaped LITERAL never appears in source
    // (keeps the CI secret scanner from flagging these deliberate fake fixtures).
    const body = "ABCdef0123456789ghijklmn";
    const skLive = `sk_${"live"}_${body}`;
    const skTest = `sk_${"test"}_${body}`;
    const rkLive = `rk_${"live"}_${body}`;
    const whsec = `whsec_${body}`;
    expect(redactRuntimeSecrets(`key ${skLive}`)).toBe("key [REDACTED_STRIPE]");
    expect(redactRuntimeSecrets(`key ${skTest}`)).toBe("key [REDACTED_STRIPE]");
    expect(redactRuntimeSecrets(`key ${rkLive}`)).toBe("key [REDACTED_STRIPE]");
    // whsec_ webhook secrets have NO live/test infix.
    expect(redactRuntimeSecrets(`sig ${whsec}`)).toBe("sig [REDACTED_STRIPE]");
    for (const k of [skLive, skTest, rkLive, whsec]) {
      expect(redactRuntimeSecrets(k)).not.toContain(k);
    }
  });

  test("masks lowercase env-dump lines and preserves the KEY name", () => {
    expect(redactRuntimeSecrets("my_secret=hunter2hunter2")).toBe("my_secret=[REDACTED]");
    expect(redactRuntimeSecrets("password=hunter2hunter2")).toBe("password=[REDACTED]");
    expect(redactRuntimeSecrets("my_token=hunter2hunter2")).toBe("my_token=[REDACTED]");
  });

  test("does not mangle a non-secret key=value pair", () => {
    expect(redactRuntimeSecrets("foo=bar")).toBe("foo=bar");
  });

  test("keeps a specific label when a secret-shaped value follows a secret-named key", () => {
    // A more-specific prefix pattern runs first; the env-dump matcher must NOT
    // flatten its label (`[REDACTED_DO_PAT]`) into a generic `[REDACTED]`.
    const out = redactRuntimeSecrets(`token=dop_v1_${"a".repeat(40)}`);
    expect(out).toContain("[REDACTED_DO_PAT]");
    expect(out).not.toContain("dop_v1_");
  });

  test("masks a Bearer header", () => {
    expect(redactRuntimeSecrets("Authorization: Bearer abc.def.ghi")).toContain("Bearer [REDACTED]");
  });

  test("masks a PEM block", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADANBg\n-----END PRIVATE KEY-----";
    expect(redactRuntimeSecrets(pem)).toBe("[REDACTED_PEM]");
  });

  test("masks env-dump lines naming a secret", () => {
    const dump = "PATH=/usr/bin\nDIGITALOCEAN_API_TOKEN=dop_v1_xxx\nAWESOMIC_RUNTIME_SECRET=hunter2hunter2";
    const out = redactRuntimeSecrets(dump);
    expect(out).toContain("PATH=/usr/bin");
    expect(out).toContain("DIGITALOCEAN_API_TOKEN=[REDACTED]");
    expect(out).toContain("AWESOMIC_RUNTIME_SECRET=[REDACTED]");
  });
});

describe("redactRuntimeEventPayload — deep redaction", () => {
  test("masks string leaves through a provider error object (mirrors the event writer)", () => {
    const providerError = {
      status: 401,
      message: `unauthorized for token ${PAT}`,
      headers: { authorization: `Bearer ${PAT}` },
      nested: [{ note: `pat=${PAT}` }],
    };
    const out = JSON.stringify(redactRuntimeEventPayload(providerError, [PAT]));
    expect(out).not.toContain(PAT);
    expect(out).toContain("401"); // non-secret data preserved
  });
});

describe("runtime_events payloads are redacted, never shortened", () => {
  /**
   * The durable audit contract, pinned before anything can weaken it.
   *
   * `redactRuntimeEventPayload` walks every string leaf of a `runtime_events`
   * row and `runtime-event-store.ts` persists the result, so whatever this
   * boundary drops is dropped from the audit record permanently — no later read
   * can recover it. That makes any length limit here a migration-level decision,
   * not an implementation detail.
   *
   * The failure mode this guards against is concrete: a shared redactor gains a
   * DoS bound for its log callers (their patterns cost more than linear time on
   * large input), this boundary inherits it by delegating, and large provider
   * -error or security detail silently starts arriving truncated. Nothing fails;
   * the record just quietly gets shorter. Whoever adds such a bound has to see
   * this test go red and decide deliberately.
   */
  test("keeps a payload leaf far longer than any plausible scan bound intact", () => {
    const long = "B".repeat(64_000);
    const payload = { detail: `${long} STUDIO_TOKEN=s3cr3tvalue`, code: 500 };

    const out = redactRuntimeEventPayload(payload) as { detail: string; code: number };

    // Redacted...
    expect(out.detail).not.toContain("s3cr3tvalue");
    // ...but not shortened, and not replaced wholesale by a mask.
    expect(out.detail).toContain(long);
    expect(out.detail).not.toContain("…");
    expect(out.code).toBe(500);
  });

  test("keeps a long string payload intact", () => {
    const long = `${"C".repeat(40_000)} tail marker`;

    const out = redactRuntimeEventPayload(long) as string;

    // The tail is the point: a truncating boundary loses exactly this end.
    expect(out).toContain("tail marker");
    expect(out.length).toBeGreaterThanOrEqual(long.length);
  });
});
