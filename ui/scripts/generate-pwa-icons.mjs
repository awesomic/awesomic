import { chromium } from "playwright";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

const GLYPH_W = 176;
const GLYPH_H = 191;
const SCALE_FRAC = 0.69;
const BG = "#FFFFFF";

const source = readFileSync(path.join(PUBLIC, "awesomic-symbol.svg"), "utf8");
const glyph = source
  .replace(/^[\s\S]*?<svg[^>]*>/, "")
  .replace(/<\/svg>\s*$/, "")
  .trim();

function masterSvg(size) {
  const scale = (SCALE_FRAC * size) / GLYPH_H;
  const tx = (size - GLYPH_W * scale) / 2;
  const ty = (size - GLYPH_H * scale) / 2;
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" xmlns="http://www.w3.org/2000/svg">` +
    `<rect x="0" y="0" width="${size}" height="${size}" fill="${BG}"/>` +
    `<g transform="translate(${tx} ${ty}) scale(${scale})">${glyph}</g>` +
    `</svg>`
  );
}

const targets = [
  { file: "apple-touch-icon.png", size: 180 },
  { file: "icons/icon-192.png", size: 192 },
  { file: "icons/icon-512.png", size: 512 },
];

const browser = await chromium.launch(
  process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : {},
);
try {
  for (const target of targets) {
    const page = await browser.newPage({
      viewport: { width: target.size, height: target.size },
      deviceScaleFactor: 1,
    });
    const svg = masterSvg(target.size);
    await page.setContent(
      `<!doctype html><html><head><style>*{margin:0;padding:0}html,body{width:${target.size}px;height:${target.size}px;background:${BG}}svg{display:block}</style></head><body>${svg}</body></html>`,
      { waitUntil: "networkidle" },
    );
    const buffer = await page.screenshot({
      clip: { x: 0, y: 0, width: target.size, height: target.size },
      omitBackground: false,
    });
    writeFileSync(path.join(PUBLIC, target.file), buffer);
    await page.close();
    console.log(`wrote ${target.file} (${target.size}x${target.size})`);
  }
} finally {
  await browser.close();
}
