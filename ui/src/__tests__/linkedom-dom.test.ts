/**
 * The helper's job is not "make a document" — it is "leave the globals in a
 * state the next test file survives". These pin the pieces that were missing
 * when suites rolled their own: the ones whose absence does not fail the suite
 * that forgot them, but the one that runs after it.
 */
import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { setupLinkedomDocument } from "./linkedom-dom";

describe("setupLinkedomDocument", () => {
  it("exposes the globals Radix reaches for, not just document and window", () => {
    setupLinkedomDocument();
    for (const name of ["document", "window", "HTMLElement", "Node", "DocumentFragment", "getComputedStyle"]) {
      expect((globalThis as Record<string, unknown>)[name]).toBeDefined();
    }
    expect((globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT).toBe(true);
  });

  /**
   * Radix narrows nodes with a bare `instanceof`, so a constructor it names and
   * this helper does not carry is a ReferenceError at mount rather than a false
   * branch — the component throws before any assertion runs. The list is derived
   * from Radix's own bundles instead of restated here, so a Radix upgrade that
   * reaches for a new one fails this test rather than a component suite that
   * happens to mount it.
   */
  it("carries every DOM constructor Radix narrows against", async () => {
    setupLinkedomDocument();
    // Bun's store keeps every package at `<name@version>/node_modules/<name>`; a recursive `**`
    // walk of the whole store took over 5 s on busy CI runners, this fixed depth finds the same files.
    const bundles = new Bun.Glob("*/node_modules/@radix-ui/*/dist/index.mjs").scan({
      cwd: resolve(import.meta.dir, "../../../node_modules/.bun"),
      absolute: true,
    });
    const named = new Set<string>();
    for await (const bundle of bundles) {
      for (const [, name] of (await Bun.file(bundle).text()).matchAll(/instanceof (HTML[A-Za-z]*Element)\b/g)) {
        named.add(name);
      }
    }
    expect(named.size).toBeGreaterThan(0);
    for (const name of named) {
      expect((globalThis as Record<string, unknown>)[name]).toBeDefined();
    }
  });

  it("makes DocumentFragment constructible, which linkedom's own class is not", () => {
    setupLinkedomDocument();
    const Fragment = (globalThis as unknown as { DocumentFragment: new () => unknown }).DocumentFragment;
    // linkedom throws "Illegal constructor" here; Radix Select does exactly this.
    const fragment = new Fragment();
    expect(fragment).toBeDefined();
    expect(fragment instanceof Fragment).toBe(true);
  });

  it("hands back a #root container to render into", () => {
    const { container, document } = setupLinkedomDocument();
    expect(container.id).toBe("root");
    expect(document.getElementById("root")).toBe(container);
  });
});
