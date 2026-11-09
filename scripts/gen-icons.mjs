/**
 * 生成 PWA 图标（PNG）。
 *
 * 与 Worker 运行时兜底共用同一套绘制/编码实现，保证静态文件与动态生成一致。
 * 修改图标设计：编辑 src/worker.js 的 renderIcon()，然后运行 `npm run icons`。
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { makeIconPng } from "../src/worker.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public");

const FILES = [
  ["icon-192.png", 192, false],
  ["icon-512.png", 512, false],
  ["icon-maskable-192.png", 192, true],
  ["icon-maskable-512.png", 512, true],
  ["apple-touch-icon.png", 180, false],
];

for (const [name, size, maskable] of FILES) {
  const png = await makeIconPng(size, maskable);
  writeFileSync(join(OUT, name), png);
  console.log(`${name}  ${size}x${size}  ${(png.length / 1024).toFixed(1)} KB`);
}
