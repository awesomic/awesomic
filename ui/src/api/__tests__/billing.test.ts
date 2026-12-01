import { afterEach, describe, expect, it, mock } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { checkPromo, continuePurchase, startPurchase } from "../billing";

installStoragePolyfills();

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
  }
});

/** Capture what the client sends, answering every call with `answer`. */
function capture(answer: unknown) {
  const sent: { url: string; body: unknown }[] = [];
  Object.defineProperty(globalThis, "window", {
    value: { location: { origin: "http://localhost" }, localStorage: globalThis.localStorage },
    configurable: true,
    writable: true,
  });
  globalThis.fetch = mock((url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(answer) } as Response);
  }) as unknown as typeof fetch;
  return sent;
}

describe("billing API in-app checkout", () => {
  it("sends the cart in the worker's snake_case wire and reads the answer back in camelCase", async () => {
    const sent = capture({
      status: "requires_action",
      client_secret: "pi_1_secret_1",
      results: [{ item: "ai_plan", status: "requires_action", error: null }],
    });

    const result = await startPurchase({
      paymentMethodId: "pm_1",
      idempotencyKey: "cart-key-for-this-test",
      items: { aiPlanKey: "pro", talentPlanId: "8141", creditsAmountCents: 5000 },
      promoCode: "SOMICTEST10",
    });

    expect(sent[0]?.url).toEndWith("/billing/purchase");
    expect(sent[0]?.body).toEqual({
      payment_method_id: "pm_1",
      idempotency_key: "cart-key-for-this-test",
      items: { ai_plan_key: "pro", talent_plan_id: "8141", credits_amount_cents: 5000 },
      promo_code: "SOMICTEST10",
    });
    // Values are data, never converted: item kinds stay snake_case.
    expect(result).toEqual({
      status: "requires_action",
      clientSecret: "pi_1_secret_1",
      results: [{ item: "ai_plan", status: "requires_action", error: null }],
    });
  });

  it("resumes a cart by its key and checks a promo against the talent plan row", async () => {
    const sent = capture({ valid: true, percent_off: 10, amount_off_cents: null, reason: null });

    await continuePurchase("cart-key-for-this-test");
    expect(await checkPromo("SOMICTEST10", { talentPlanId: "8141" })).toEqual({
      valid: true,
      percentOff: 10,
      amountOffCents: null,
      reason: null,
    });

    expect(sent.map(({ url, body }) => [url.replace(/^.*\/billing/, "/billing"), body])).toEqual([
      ["/billing/purchase/confirm", { idempotency_key: "cart-key-for-this-test" }],
      ["/billing/promo", { code: "SOMICTEST10", talent_plan_id: "8141" }],
    ]);
  });
});
