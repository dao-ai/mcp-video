import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const exe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const N = 30;

async function one(browser, tag, quality) {
  const page = await browser.newPage({ viewport: { width: 1080, height: 1920 } });
  await page.goto("http://localhost:3000/render/demo", { waitUntil: "networkidle" });
  const dir = path.join(os.tmpdir(), `mb-${tag}`);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const t0 = Date.now();
  for (let i = 0; i < N; i++) {
    await page.evaluate(async (ms) => {
      window.__seek?.(ms);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, i * 100);
    await page.screenshot({ path: path.join(dir, `${i}.jpg`), type: "jpeg", quality });
  }
  return (Date.now() - t0) / N;
}

// 单浏览器 单页
{
  const b = await chromium.launch({ executablePath: exe, headless: true, args: ["--hide-scrollbars"] });
  console.log(`单浏览器 1 页 q96: ${(await one(b, "a", 96)).toFixed(1)} ms/帧`);
  console.log(`单浏览器 1 页 q85: ${(await one(b, "b", 85)).toFixed(1)} ms/帧`);
  await b.close();
}

// 双浏览器并行
{
  const b1 = await chromium.launch({ executablePath: exe, headless: true, args: ["--hide-scrollbars"] });
  const b2 = await chromium.launch({ executablePath: exe, headless: true, args: ["--hide-scrollbars"] });
  const t0 = Date.now();
  const [m1, m2] = await Promise.all([one(b1, "c", 96), one(b2, "d", 96)]);
  const perFrame = (Date.now() - t0) / (N * 2);
  console.log(`双浏览器并行（各 ${m1.toFixed(0)}/${m2.toFixed(0)} ms）合计: ${perFrame.toFixed(1)} ms/帧`);
  await b1.close();
  await b2.close();
}
