import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const exe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir = path.join(os.tmpdir(), "bench-frames");
await fs.rm(dir, { recursive: true, force: true });
await fs.mkdir(dir, { recursive: true });

const browser = await chromium.launch({ executablePath: exe, headless: true, args: ["--hide-scrollbars"] });
const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
await page.goto("http://localhost:3000/render/demo", { waitUntil: "networkidle" });

const seekOnly = async (t) => {
  await page.evaluate(async (ms) => {
    window.__seek?.(ms);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, t);
};

async function bench(label, fn, n = 20) {
  const t0 = Date.now();
  for (let i = 0; i < n; i++) await fn(i * 50);
  const ms = (Date.now() - t0) / n;
  console.log(`${label}: ${ms.toFixed(1)} ms/帧`);
}

await bench("seek+rAF 只有", seekOnly);
await bench("seek+rAF + png 截图", async (t) => {
  await seekOnly(t);
  await page.screenshot({ path: path.join(dir, "a.png"), type: "png" });
});
await bench("seek+rAF + jpeg(q95) 截图", async (t) => {
  await seekOnly(t);
  await page.screenshot({ path: path.join(dir, "a.jpg"), type: "jpeg", quality: 95 });
});
await bench("仅 png 截图(不 seek)", async () => {
  await page.screenshot({ path: path.join(dir, "b.png"), type: "png" });
});
await bench("仅 jpeg 截图(不 seek)", async () => {
  await page.screenshot({ path: path.join(dir, "b.jpg"), type: "jpeg", quality: 95 });
});

const t1 = Date.now();
for (let i = 0; i < 20; i++) await page.screenshot({ path: path.join(dir, `seq-${i}.png`), type: "png" });
console.log(`顺序写不同文件名 png: ${((Date.now() - t1) / 20).toFixed(1)} ms/帧`);

await browser.close();
