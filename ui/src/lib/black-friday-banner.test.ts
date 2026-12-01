import { describe, expect, test } from "bun:test";
import {
  type BlackFridayBannerInput,
  blackFridayBannerVariant,
  holdsBlackFridayPack,
  shouldOfferBlackFriday,
  shouldShowBlackFridayBanner,
} from "./black-friday-banner";

const eligible: BlackFridayBannerInput = {
  signedIn: true,
  campaignEnabled: true,
  native: false,
  billingVisible: true,
  pathname: "/explore",
};

describe("shouldShowBlackFridayBanner", () => {
  test("shows for a signed-in client on the web while the campaign is on", () => {
    expect(shouldShowBlackFridayBanner(eligible)).toBe(true);
  });

  test("a path that only starts like the Admin still shows it", () => {
    expect(shouldShowBlackFridayBanner({ ...eligible, pathname: "/administrator" })).toBe(true);
  });

  test.each([
    ["signed out", { signedIn: false }],
    ["campaign off", { campaignEnabled: false }],
    ["native shell", { native: true }],
    ["billing hidden", { billingVisible: false }],
    ["on the Black Friday page", { pathname: "/black-friday" }],
    ["under the Black Friday page", { pathname: "/black-friday/return" }],
    ["on the in-app Black Friday page", { pathname: "/settings/black-friday" }],
    ["in the Admin", { pathname: "/admin" }],
    ["on an Admin section", { pathname: "/admin/dashboard" }],
  ] satisfies [string, Partial<BlackFridayBannerInput>][])("hidden when %s", (_name, change) => {
    expect(shouldShowBlackFridayBanner({ ...eligible, ...change })).toBe(false);
  });
});

describe("shouldOfferBlackFriday", () => {
  test("offers to a signed-in client on the web while the campaign is on, on any page", () => {
    expect(shouldOfferBlackFriday({ ...eligible, pathname: "/settings/black-friday" } as BlackFridayBannerInput)).toBe(
      true,
    );
  });

  test.each([
    ["signed out", { signedIn: false }],
    ["campaign off", { campaignEnabled: false }],
    ["native shell", { native: true }],
    ["billing hidden", { billingVisible: false }],
  ] satisfies [string, Partial<BlackFridayBannerInput>][])("hidden when %s", (_name, change) => {
    expect(shouldOfferBlackFriday({ ...eligible, ...change })).toBe(false);
  });
});

describe("blackFridayBannerVariant", () => {
  const newClient = { ownsPack: true, hasOtherPlan: false, bookingUrl: "https://cal.example/call" };

  test("a Black Friday-only client with a booking link gets Book a call", () => {
    expect(blackFridayBannerVariant(newClient)).toBe("book_call");
  });

  test.each([
    ["holds no pack", { ownsPack: false }],
    ["has another plan", { hasOtherPlan: true }],
    ["there is no booking link", { bookingUrl: null }],
  ] satisfies [string, Partial<typeof newClient>][])("shows the packs when %s", (_name, change) => {
    expect(blackFridayBannerVariant({ ...newClient, ...change })).toBe("packs");
  });
});

describe("holdsBlackFridayPack", () => {
  test("counts used and unused packs", () => {
    expect(holdsBlackFridayPack({ owned: [], packs: [] })).toBe(false);
    expect(holdsBlackFridayPack({ owned: [], packs: [{ id: "1", packKey: "a" }] })).toBe(true);
    expect(holdsBlackFridayPack({ owned: [{ id: "1" }] as never, packs: [] })).toBe(true);
  });
});
