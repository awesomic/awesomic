import { afterAll, describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ToasterProps } from "sonner";
import * as realSonner from "sonner";

const realSonnerModule = { ...realSonner };

mock.module("sonner", () => ({
  ...realSonnerModule,
  Toaster: ({ offset, mobileOffset }: ToasterProps) => {
    const side = (value: ToasterProps["offset"], key: "top" | "right" | "bottom" | "left") =>
      typeof value === "object" ? value[key] : value;
    return (
      <div
        data-mobile-offset-top={side(mobileOffset, "top")}
        data-mobile-offset-right={side(mobileOffset, "right")}
        data-mobile-offset-bottom={side(mobileOffset, "bottom")}
        data-mobile-offset-left={side(mobileOffset, "left")}
        data-offset-top={side(offset, "top")}
        data-offset-right={side(offset, "right")}
        data-offset-bottom={side(offset, "bottom")}
        data-offset-left={side(offset, "left")}
      />
    );
  },
}));

const { Toaster } = await import("../sonner");

afterAll(() => {
  mock.module("sonner", () => realSonnerModule);
});

describe("Toaster", () => {
  test("keeps mobile notifications below the device top safe area", () => {
    const html = renderToStaticMarkup(<Toaster />);

    expect(html).toContain('data-mobile-offset-top="calc(var(--app-inset-top) + 1rem)"');
  });

  test("keeps every mobile edge clear of its safe-area inset", () => {
    const html = renderToStaticMarkup(<Toaster />);

    for (const side of ["right", "bottom", "left"]) {
      expect(html).toContain(`data-mobile-offset-${side}="calc(var(--app-inset-${side}) + 1rem)"`);
    }
  });

  test("adds the safe-area insets to Sonner's 24px desktop-layout offset, so a wide phone's toast clears them", () => {
    const html = renderToStaticMarkup(<Toaster />);

    for (const side of ["top", "right", "bottom", "left"]) {
      expect(html).toContain(`data-offset-${side}="calc(var(--app-inset-${side}) + 24px)"`);
    }
  });

  test("keeps explicit mobile placement overrides available", () => {
    const html = renderToStaticMarkup(<Toaster mobileOffset={{ top: "2rem" }} />);

    expect(html).toContain('data-mobile-offset-top="2rem"');
  });
});
