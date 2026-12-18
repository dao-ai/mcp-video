import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const exe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const N = 20;

async function run(label, launchOpts, quality = 90) {
  const b = await chromium.launch({ executablePath: exe, ...launchOpts });
  const page = await b.newPage({ viewport: { width: 1080, height: 1920 } });
  await page.goto("http://localhost:3000/render/demo", { waitUntil: "networkidle" });
  const dir = path.join(os.tmpdir(), "mb-x");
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
  console.log(`${label}: ${((Date.now() - t0) / N).toFixed(1)} ms/帧`);
  await b.close();
}

await run("headless 默认", { headless: true });
await run("headless +disable-gpu", { headless: true, args: ["--disable-gpu", "--hide-scrollbars"] });
await run("headful", { headless: false, args: ["--hide-scrollbars", "--window-position=-2400,-2400"] });
