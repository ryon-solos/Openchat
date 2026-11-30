// Developer script: renders public/icons/openchat.svg into the PNG, ICO and
// ICNS files the browser tab, installed web app and desktop launchers use.
// Needs Playwright (dev only). Run: node scripts/build-icons.mjs
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "icons");
const svg = fs.readFileSync(path.join(dir, "openchat.svg"), "utf8");

const browser = await chromium.launch();
const page = await browser.newPage();
const png = {};
for (const size of [16, 32, 48, 64, 128, 180, 192, 256, 512, 1024]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace("<svg ", `<svg width="${size}" height="${size}" `)}</body></html>`);
  png[size] = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } });
}
await browser.close();

for (const size of [16, 32, 180, 192, 256, 512]) fs.writeFileSync(path.join(dir, `openchat-${size}.png`), png[size]);
fs.copyFileSync(path.join(dir, "openchat.svg"), path.join(dir, "..", "favicon.svg"));

// ICO with embedded PNGs (Windows Vista and later read these).
function ico(sizes) {
  const imgs = sizes.map((s) => png[s]);
  const header = Buffer.alloc(6 + 16 * imgs.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(imgs.length, 4);
  let offset = header.length;
  imgs.forEach((img, i) => {
    const s = sizes[i];
    const e = 6 + i * 16;
    header.writeUInt8(s >= 256 ? 0 : s, e);
    header.writeUInt8(s >= 256 ? 0 : s, e + 1);
    header.writeUInt8(0, e + 2);
    header.writeUInt8(0, e + 3);
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(img.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += img.length;
  });
  return Buffer.concat([header, ...imgs]);
}
fs.writeFileSync(path.join(dir, "openchat.ico"), ico([16, 32, 48, 64, 128, 256]));
fs.writeFileSync(path.join(dir, "..", "favicon.ico"), ico([16, 32, 48]));

// ICNS with embedded PNGs (macOS 10.7+): ic07=128, ic08=256, ic09=512, ic10=1024.
function icns(entries) {
  const parts = entries.map(([type, size]) => {
    const h = Buffer.alloc(8);
    h.write(type, 0, "ascii");
    h.writeUInt32BE(png[size].length + 8, 4);
    return Buffer.concat([h, png[size]]);
  });
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.write("icns", 0, "ascii");
  head.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([head, body]);
}
fs.writeFileSync(path.join(dir, "openchat.icns"), icns([["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024]]));
console.log("icons written to", dir);
