import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildFontsCss, buildFontsManifest, parseFontMeta } from "../font-face-css.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "fonts");

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

// ───────────────────────── synthetic SFNT builders ─────────────────────────
// Minimal, valid-enough sfnt buffers so parseFontMeta's name/OS-2/fvar branches
// are exercised deterministically without shipping large binaries.

function utf16be(value: string): Uint8Array {
  const out = new Uint8Array(value.length * 2);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    out[i * 2] = (code >> 8) & 0xff;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

interface NameRecord {
  platformID: number;
  encodingID: number;
  languageID: number;
  nameID: number;
  value: string;
}

function buildNameTable(records: NameRecord[]): Uint8Array {
  const encoded = records.map((r) => (r.platformID === 1 ? new TextEncoder().encode(r.value) : utf16be(r.value)));
  const stringOffset = 6 + records.length * 12;
  const stringsLength = encoded.reduce((sum, b) => sum + b.length, 0);
  const buf = new Uint8Array(stringOffset + stringsLength);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 0); // format
  view.setUint16(2, records.length); // count
  view.setUint16(4, stringOffset);
  let cursor = stringOffset;
  records.forEach((r, i) => {
    const base = 6 + i * 12;
    const bytes = encoded[i] as Uint8Array;
    view.setUint16(base, r.platformID);
    view.setUint16(base + 2, r.encodingID);
    view.setUint16(base + 4, r.languageID);
    view.setUint16(base + 6, r.nameID);
    view.setUint16(base + 8, bytes.length);
    view.setUint16(base + 10, cursor - stringOffset);
    buf.set(bytes, cursor);
    cursor += bytes.length;
  });
  return buf;
}

function buildOS2(weight: number, italic: boolean): Uint8Array {
  const buf = new Uint8Array(96);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 4); // version
  view.setUint16(4, weight); // usWeightClass
  view.setUint16(62, italic ? 0x01 : 0x40); // fsSelection
  return buf;
}

function fixed(value: number): number {
  return Math.round(value * 65536);
}

function buildFvar(min: number, def: number, max: number): Uint8Array {
  const buf = new Uint8Array(16 + 20);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 1); // major
  view.setUint16(2, 0); // minor
  view.setUint16(4, 16); // axesArrayOffset
  view.setUint16(6, 2); // reserved
  view.setUint16(8, 1); // axisCount
  view.setUint16(10, 20); // axisSize
  view.setUint16(12, 0); // instanceCount
  view.setUint16(14, 0); // instanceSize
  const axis = 16;
  buf.set(new TextEncoder().encode("wght"), axis);
  view.setInt32(axis + 4, fixed(min));
  view.setInt32(axis + 8, fixed(def));
  view.setInt32(axis + 12, fixed(max));
  view.setUint16(axis + 16, 0); // flags
  view.setUint16(axis + 18, 0); // axisNameID
  return buf;
}

function buildSfnt(tables: { tag: string; data: Uint8Array }[]): Uint8Array {
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  const padded = (n: number) => (n + 3) & ~3;
  let dataSize = 0;
  for (const t of tables) dataSize += padded(t.data.length);
  const buf = new Uint8Array(headerSize + dataSize);
  const view = new DataView(buf.buffer);
  view.setUint32(0, 0x00010000); // sfnt version
  view.setUint16(4, numTables);
  let dataCursor = headerSize;
  tables.forEach((t, i) => {
    const rec = 12 + i * 16;
    const tag = new TextEncoder().encode(t.tag.padEnd(4, " "));
    buf.set(tag.subarray(0, 4), rec);
    view.setUint32(rec + 4, 0); // checksum
    view.setUint32(rec + 8, dataCursor); // offset
    view.setUint32(rec + 12, t.data.length); // length
    buf.set(t.data, dataCursor);
    dataCursor += padded(t.data.length);
  });
  return buf;
}

function sfntWith(opts: {
  family16?: string;
  family1?: string;
  subfamily17?: string;
  subfamily2?: string;
  weight?: number;
  italic?: boolean;
  variable?: { min: number; def: number; max: number };
}): Uint8Array {
  const records: NameRecord[] = [];
  const push = (nameID: number, value?: string) => {
    if (value === undefined) return;
    records.push({ platformID: 3, encodingID: 1, languageID: 0x409, nameID, value });
  };
  push(1, opts.family1);
  push(2, opts.subfamily2);
  push(16, opts.family16);
  push(17, opts.subfamily17);
  const tables: { tag: string; data: Uint8Array }[] = [
    { tag: "name", data: buildNameTable(records) },
    { tag: "OS/2", data: buildOS2(opts.weight ?? 400, opts.italic ?? false) },
  ];
  if (opts.variable) {
    tables.push({ tag: "fvar", data: buildFvar(opts.variable.min, opts.variable.def, opts.variable.max) });
  }
  return buildSfnt(tables);
}

// ───────────────────────────── parseFontMeta ─────────────────────────────

describe("parseFontMeta — name table over filename", () => {
  test("reads family and weight from the name table, ignoring a dirty filename", () => {
    const bytes = sfntWith({ family16: "Cosmica", subfamily17: "Bold", weight: 700 });
    const meta = parseFontMeta(bytes, "Cosmica-Thin (10).woff2");
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(700);
    expect(meta.style).toBe("normal");
    expect(meta.isVariable).toBe(false);
  });

  test("detects italic via OS/2 fsSelection", () => {
    const bytes = sfntWith({ family16: "Cosmica", subfamily17: "Bold Italic", weight: 700, italic: true });
    const meta = parseFontMeta(bytes, "whatever.ttf");
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(700);
    expect(meta.style).toBe("italic");
  });

  test("falls back to nameID 1/2 when typographic names (16/17) are absent", () => {
    const bytes = sfntWith({ family1: "Cosmica", subfamily2: "Regular", weight: 400 });
    const meta = parseFontMeta(bytes, "x.ttf");
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(400);
  });

  test("detects a variable font and reports its weight range", () => {
    const bytes = sfntWith({ family16: "CosmicaVF", variable: { min: 100, def: 400, max: 900 } });
    const meta = parseFontMeta(bytes, "CosmicaVF.ttf");
    expect(meta.family).toBe("CosmicaVF");
    expect(meta.isVariable).toBe(true);
    expect(meta.weightRange).toEqual({ min: 100, max: 900 });
  });
});

describe("parseFontMeta — real-world foundry quirks", () => {
  test("prefers the subfamily weight token when usWeightClass is non-standard", () => {
    // Cosmica's real OTFs ship usWeightClass=741 for "Book", 838 for "Heavy" etc.
    const book = sfntWith({ family16: "Cosmica", subfamily17: "Book", weight: 741 });
    expect(parseFontMeta(book, "Cosmica-Book.otf")).toMatchObject({ family: "Cosmica", weight: 400, style: "normal" });

    const heavy = sfntWith({ family16: "Cosmica", subfamily17: "Heavy Italic", weight: 838, italic: true });
    expect(parseFontMeta(heavy, "Cosmica-HeavyItalic.otf")).toMatchObject({
      family: "Cosmica",
      weight: 900,
      style: "italic",
    });
  });

  test("falls back to the filename when the embedded name table is an obfuscated webfont", () => {
    // Cosmica's woff/woff2 webfonts carry placeholder names + non-standard weights.
    const junk = sfntWith({
      family16: "Copyright Labor and Wait",
      family1: "Copyright Labor and Wait",
      subfamily17: "Not for desktop use",
      subfamily2: "Not for desktop use",
      weight: 781,
    });
    expect(parseFontMeta(junk, "Cosmica-Bold.woff2")).toMatchObject({
      family: "Cosmica",
      weight: 700,
      style: "normal",
    });
    expect(parseFontMeta(junk, "Cosmica-HeavyItalic.woff2")).toMatchObject({
      family: "Cosmica",
      weight: 900,
      style: "italic",
    });
  });

  test("still trusts a standard usWeightClass from a clean name table", () => {
    const bytes = sfntWith({ family16: "Cosmica", subfamily17: "Bold", weight: 700 });
    expect(parseFontMeta(bytes, "weird-name.otf")).toMatchObject({ family: "Cosmica", weight: 700 });
  });
});

describe("parseFontMeta — filename fallback when bytes are unreadable", () => {
  test("derives family/weight from a clean filename", () => {
    const meta = parseFontMeta(new Uint8Array([1, 2, 3, 4]), "Cosmica-Bold.woff2");
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(700);
    expect(meta.style).toBe("normal");
  });

  test("derives italic from the filename", () => {
    const meta = parseFontMeta(new Uint8Array([0]), "Cosmica-Italic.woff2");
    expect(meta.style).toBe("italic");
    expect(meta.weight).toBe(400);
  });

  test("strips the seeded {uuid}- prefix from the workspace path", () => {
    const meta = parseFontMeta(
      new Uint8Array([0]),
      ".studio/refs/project-files/99999999-9999-4999-8999-999999999999-Cosmica-Bold.woff2",
    );
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(700);
  });
});

describe("parseFontMeta — real container formats", () => {
  test("parses a real .ttf", () => {
    const meta = parseFontMeta(readFixture("cosmica-regular.ttf"), "cosmica-regular.ttf");
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(400);
    expect(meta.style).toBe("normal");
  });

  test("parses a real .woff (zlib per-table)", () => {
    const meta = parseFontMeta(readFixture("cosmica-bold.woff"), "cosmica-bold.woff");
    expect(meta.family).toBe("Cosmica");
    expect(meta.weight).toBe(700);
  });

  test("parses a real .woff2 (brotli whole-stream)", () => {
    const meta = parseFontMeta(readFixture("cosmica-italic.woff2"), "cosmica-italic.woff2");
    expect(meta.family).toBe("Cosmica");
    expect(meta.style).toBe("italic");
  });
});

// ───────────────────────────── buildFontsCss ─────────────────────────────

describe("buildFontsCss", () => {
  const woff2 = readFixture("cosmica-regular.woff2");
  const woff = readFixture("cosmica-regular.woff");

  test("emits one @font-face per family/weight/style with a data: src", () => {
    const css = buildFontsCss([
      {
        meta: parseFontMeta(readFixture("cosmica-regular.woff2"), "r.woff2"),
        bytes: readFixture("cosmica-regular.woff2"),
        mime: "font/woff2",
      },
      {
        meta: parseFontMeta(readFixture("cosmica-bold.woff2"), "b.woff2"),
        bytes: readFixture("cosmica-bold.woff2"),
        mime: "font/woff2",
      },
    ]);
    expect(css.match(/@font-face/g)?.length).toBe(2);
    expect(css).toContain('font-family: "Cosmica"');
    expect(css).toContain("font-weight: 400");
    expect(css).toContain("font-weight: 700");
    expect(css).toContain("src: url(data:font/woff2;base64,");
    expect(css).toContain('format("woff2")');
  });

  test("prefers woff2 and drops the duplicate woff for the same family/weight/style", () => {
    const css = buildFontsCss([
      { meta: parseFontMeta(woff, "r.woff"), bytes: woff, mime: "font/woff" },
      { meta: parseFontMeta(woff2, "r.woff2"), bytes: woff2, mime: "font/woff2" },
    ]);
    expect(css.match(/@font-face/g)?.length).toBe(1);
    expect(css).toContain('format("woff2")');
    expect(css).not.toContain('format("woff")');
  });

  test("emits a weight range for variable fonts", () => {
    const vf = sfntWith({ family16: "CosmicaVF", variable: { min: 100, def: 400, max: 900 } });
    const css = buildFontsCss([{ meta: parseFontMeta(vf, "vf.ttf"), bytes: vf, mime: "font/ttf" }]);
    expect(css.match(/@font-face/g)?.length).toBe(1);
    expect(css).toContain("font-weight: 100 900");
  });

  test("respects the embed budget and skips oversized faces", () => {
    const css = buildFontsCss(
      [
        { meta: parseFontMeta(woff2, "r.woff2"), bytes: woff2, mime: "font/woff2" },
        {
          meta: parseFontMeta(readFixture("cosmica-bold.woff2"), "b.woff2"),
          bytes: readFixture("cosmica-bold.woff2"),
          mime: "font/woff2",
        },
      ],
      { maxTotalEmbedBytes: woff2.byteLength + 10 },
    );
    expect(css.match(/@font-face/g)?.length).toBe(1);
  });

  test("returns empty string when given no fonts", () => {
    expect(buildFontsCss([])).toBe("");
  });
});

// ──────────────────────────── buildFontsManifest ────────────────────────────

describe("buildFontsManifest", () => {
  test("groups weights and styles per family", () => {
    const manifest = buildFontsManifest([
      parseFontMeta(readFixture("cosmica-regular.woff2"), "r.woff2"),
      parseFontMeta(readFixture("cosmica-bold.woff2"), "b.woff2"),
      parseFontMeta(readFixture("cosmica-italic.woff2"), "i.woff2"),
    ]);
    expect(manifest.families).toHaveLength(1);
    const family = manifest.families[0]!;
    expect(family.family).toBe("Cosmica");
    expect(family.weights.sort((a, b) => a - b)).toEqual([400, 700]);
    expect(family.styles.sort()).toEqual(["italic", "normal"]);
    expect(family.variable).toBe(false);
  });

  test("reports variable families with their weight range", () => {
    const vf = sfntWith({ family16: "CosmicaVF", variable: { min: 100, def: 400, max: 900 } });
    const manifest = buildFontsManifest([parseFontMeta(vf, "vf.ttf")]);
    expect(manifest.families[0]!.variable).toBe(true);
    expect(manifest.families[0]!.weightRange).toEqual({ min: 100, max: 900 });
  });
});
