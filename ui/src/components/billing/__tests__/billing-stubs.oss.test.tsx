// Public-only test (open-source edition): hidden billing pages and the top-up dialog render nothing.
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { BillingPage } from "@/pages/BillingPage";
import { PricingPage } from "@/pages/PricingPage";
import { TopupModal } from "../TopupModal";

describe("ee-billing UI stubs", () => {
  test("Plans & pricing, /pricing and the top-up dialog render nothing", () => {
    expect(renderToString(<BillingPage />)).toBe("");
    expect(renderToString(<PricingPage />)).toBe("");
    expect(renderToString(<TopupModal open onClose={() => {}} plan="pro" />)).toBe("");
  });
});
