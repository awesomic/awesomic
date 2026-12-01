import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { MarketingFooter, MarketingNav } from "../MarketingShell";

const internalAdmission = await import("../../../lib/internal-admission");

afterEach(() => mock.restore());

// Open-source edition: no Pricing or Download page, so the marketing shell links neither.
describe("marketing links without Pricing and Download", () => {
  test("header and footer keep Sign in and drop Pricing and Download in every admission mode", () => {
    for (const mode of ["public", "invite-only"] as const) {
      spyOn(internalAdmission, "useInternalAdmissionMode").mockReturnValue(mode);
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <MarketingNav />
          <MarketingFooter />
        </MemoryRouter>,
      );
      expect(html).toContain('href="/login"');
      expect(html).not.toContain('href="/pricing"');
      expect(html).not.toContain('href="/download"');
    }
  });
});
