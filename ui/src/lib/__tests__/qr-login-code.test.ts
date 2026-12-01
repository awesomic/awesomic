import { describe, expect, test } from "bun:test";
import { hostOf, localOrigin, STUDIO, SUPER } from "../../test-utils/qr-hosts";
import {
  buildQrLoginUrl,
  environmentName,
  environmentSwitchOptions,
  formatCountdown,
  formatQrNumber,
  formatRequestedAgo,
  localQrDeadline,
  parseQrFragment,
  parseQrLoginPayload,
} from "../qr-login-code";

const CODE = `${"A".repeat(42)}_`;
const LOCAL = localOrigin(5173);
const ALLOWED = [STUDIO, SUPER, LOCAL];

describe("parseQrLoginPayload", () => {
  test("reads a request and an offer on an allowed https origin", () => {
    expect(parseQrLoginPayload(`${SUPER}/qr#r.${CODE}`, ALLOWED)).toEqual({
      origin: SUPER,
      kind: "request",
      code: CODE,
    });
    expect(parseQrLoginPayload(`${STUDIO}/qr#o.${CODE}`, ALLOWED)?.kind).toBe("offer");
  });

  test("allows plain http only for the local dev stack", () => {
    expect(parseQrLoginPayload(`${LOCAL}/qr#o.${CODE}`, ALLOWED)?.origin).toBe(LOCAL);
    expect(parseQrLoginPayload(`http://${hostOf(STUDIO)}/qr#o.${CODE}`, ALLOWED)).toBeNull();
    expect(
      parseQrLoginPayload(`http://evil.example:5173/qr#o.${CODE}`, [...ALLOWED, "http://evil.example:5173"]),
    ).toBeNull();
  });

  test("refuses anything that is not exactly a QR sign-in link on an allowed origin", () => {
    const refused = [
      `https://evil.example/qr#o.${CODE}`,
      `https://user:pw@${hostOf(STUDIO)}/qr#o.${CODE}`,
      `${STUDIO}@evil.example/qr#o.${CODE}`,
      `${STUDIO}:8443/qr#o.${CODE}`,
      `${STUDIO}/qr/#o.${CODE}`,
      `${STUDIO}/login#o.${CODE}`,
      `${STUDIO}/qr?x=1#o.${CODE}`,
      `${STUDIO}/qr#x.${CODE}`,
      `${STUDIO}/qr#o.${CODE}A`,
      `${STUDIO}/qr#o.${CODE.slice(1)}`,
      `${STUDIO}/qr#o.${CODE.slice(1)}=`,
      `${STUDIO}/qr`,
      "not a url",
      "",
    ];
    for (const value of refused) expect(parseQrLoginPayload(value, ALLOWED)).toBeNull();
  });

  test("bare fragments", () => {
    expect(parseQrFragment(`#o.${CODE}`)).toEqual({ kind: "offer", code: CODE });
    expect(parseQrFragment(`#r.${CODE}`)).toEqual({ kind: "request", code: CODE });
    expect(parseQrFragment(`#o.${CODE}.extra`)).toBeNull();
  });
});

describe("buildQrLoginUrl", () => {
  test("puts the code in the fragment of the page's own /qr link, and parses back", () => {
    const code = "A".repeat(43);
    const url = buildQrLoginUrl(SUPER, "offer", code);
    expect(url).toBe(`${SUPER}/qr#o.${code}`);
    expect(parseQrLoginPayload(url, [SUPER])).toEqual({
      origin: SUPER,
      kind: "offer",
      code,
    });
    expect(buildQrLoginUrl(localOrigin(5254), "request", code)).toBe(`${localOrigin(5254)}/qr#r.${code}`);
  });
});

describe("display helpers", () => {
  test("names any other environment by its host (release hosts: qr-login-release-hosts.test.ts)", () => {
    expect(environmentName(LOCAL)).toBe(hostOf(LOCAL));
    expect(environmentName("https://studio.example.test")).toBe("studio.example.test");
  });

  test("numbers, countdowns, and request age", () => {
    expect(formatQrNumber(7)).toBe("07");
    expect(formatQrNumber("42")).toBe("42");
    expect(formatCountdown(102_000)).toBe("1:42");
    expect(formatCountdown(-5)).toBe("0:00");
    expect(formatRequestedAgo(1_000, 13_000)).toBe("12 s ago");
    expect(formatRequestedAgo(0, 180_000)).toBe("3 min ago");
  });

  test("reads the expiry as a time-to-live so a skewed clock cannot kill or stretch a code", () => {
    expect(localQrDeadline(1_000 + 90_000, 1_000)).toBe(91_000);
    expect(localQrDeadline(0, 1_000)).toBe(121_000);
    expect(localQrDeadline(1_000 + 3_600_000, 1_000)).toBe(121_000);
  });
});

describe("environmentSwitchOptions", () => {
  const ANA = "ana@example.com";

  test("someone signed in to one environment never sees the switcher, however many they opened", () => {
    expect(
      environmentSwitchOptions({
        current: STUDIO,
        default: STUDIO,
        accounts: [{ origin: STUDIO, email: ANA }],
      }),
    ).toBeNull();
    // Opened Super once, never signed in there.
    expect(environmentSwitchOptions({ current: STUDIO, default: STUDIO, accounts: [] })).toBeNull();
  });

  test("signed in to Studio and Super: both listed, Studio first, each with its account", () => {
    expect(
      environmentSwitchOptions({
        current: SUPER,
        default: STUDIO,
        accounts: [
          { origin: SUPER, email: ANA },
          { origin: STUDIO, email: "ana@client.com" },
        ],
      }),
    ).toEqual([
      { origin: STUDIO, label: environmentName(STUDIO), current: false, email: "ana@client.com" },
      { origin: SUPER, label: expect.any(String), current: true, email: ANA },
    ]);
  });

  test("the sign-in page away from Studio always offers Studio, even with no sign-in there", () => {
    const hosts = { current: SUPER, default: STUDIO, accounts: [] };
    expect(environmentSwitchOptions(hosts)).toBeNull();
    expect(environmentSwitchOptions(hosts, { offerDefault: true })).toEqual([
      { origin: STUDIO, label: environmentName(STUDIO), current: false, email: null },
      { origin: SUPER, label: expect.any(String), current: true, email: null },
    ]);
    // On Studio itself there is nothing to go back to.
    expect(
      environmentSwitchOptions({ current: STUDIO, default: STUDIO, accounts: [] }, { offerDefault: true }),
    ).toBeNull();
  });

  test("signed out here but signed in elsewhere: offers the way back", () => {
    const LOCAL_SECOND = localOrigin(5255);
    const options = environmentSwitchOptions({
      current: LOCAL_SECOND,
      default: LOCAL,
      accounts: [{ origin: LOCAL, email: ANA }],
    });
    expect(options?.map((option) => [option.origin, option.current, option.email])).toEqual([
      [LOCAL, false, ANA],
      [LOCAL_SECOND, true, null],
    ]);
  });
});
