import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { LiquidGlassPanel, liquidGlassPanelVariants } from "../liquid-glass-panel";

const liquidGlassCss = await Bun.file(new URL("../liquid-glass-panel.css", import.meta.url)).text();

describe("LiquidGlassPanel", () => {
  it("gives each panel its own matching SVG backdrop filter", () => {
    const html = renderToStaticMarkup(
      <>
        <LiquidGlassPanel>First</LiquidGlassPanel>
        <LiquidGlassPanel>Second</LiquidGlassPanel>
      </>,
    );
    const filterIds = [...html.matchAll(/<filter id="([^"]+)"/g)].map((match) => match[1]);

    expect(filterIds).toHaveLength(2);
    expect(new Set(filterIds).size).toBe(2);
    for (const filterId of filterIds) {
      expect(html).toContain(`--liquid-glass-filter:url(&quot;#${filterId}&quot;)`);
    }
  });

  it("keeps the subtle strength as an explicit reusable variant", () => {
    expect(liquidGlassPanelVariants({ strength: "subtle" })).toContain("liquid-glass-panel--subtle");
  });

  it("offers a crystal variant for compact refracting controls", () => {
    expect(liquidGlassPanelVariants({ strength: "crystal" })).toContain("liquid-glass-panel--crystal");
  });

  it("offers a stronger readable glass treatment for text-heavy overlays", () => {
    expect(liquidGlassPanelVariants({ strength: "strong" })).toContain("liquid-glass-panel--strong");
  });

  it("increases displacement monotonically with the glass strength", () => {
    const subtle = renderToStaticMarkup(<LiquidGlassPanel strength="subtle">Subtle</LiquidGlassPanel>);
    const regular = renderToStaticMarkup(<LiquidGlassPanel>Regular</LiquidGlassPanel>);
    const strong = renderToStaticMarkup(<LiquidGlassPanel strength="strong">Strong</LiquidGlassPanel>);

    expect(subtle).toContain('scale="6"');
    expect(regular).toContain('scale="11"');
    expect(strong).toContain('scale="12"');
  });

  it("supports a real per-instance radius override", () => {
    const html = renderToStaticMarkup(<LiquidGlassPanel radius="0.375rem">Compact</LiquidGlassPanel>);

    expect(html).toContain("--liquid-glass-radius:0.375rem");
  });

  it("uses an opaque, refraction-free reduced-transparency fallback", () => {
    const reducedTransparencyStart = liquidGlassCss.indexOf("@media (prefers-reduced-transparency: reduce)");
    const reducedTransparencyEnd = liquidGlassCss.indexOf("@media (prefers-contrast: more)");
    const reducedTransparencyRules = liquidGlassCss.slice(reducedTransparencyStart, reducedTransparencyEnd);

    expect(reducedTransparencyStart).toBeGreaterThan(-1);
    expect(reducedTransparencyEnd).toBeGreaterThan(reducedTransparencyStart);
    expect(liquidGlassCss).toContain("--liquid-glass-reduced-transparency-tint: rgb(255 255 255 / 98%);");
    expect(reducedTransparencyRules).toContain("background: var(--liquid-glass-reduced-transparency-tint);");
    expect(reducedTransparencyRules).toMatch(/\.liquid-glass-panel__refraction \{\s*display: none;/);
  });
});
