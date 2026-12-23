// 页面音频（Web Audio 合成）离线抓取的实机自检：
//   node test/page-audio.mjs
// 1) 抓 test/pages/page-audio.html 的 6 秒音效 → WAV
// 2) 用 ffmpeg 量时长 + 响度，确认不是静音、长度对得上
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { capturePageAudio } from "../dist/page-audio.js";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const pagePath = path.resolve("test/pages/page-audio.html");
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-pageaudio-"));
const outPath = path.join(outDir, "page-audio.wav");

const started = Date.now();
const result = await capturePageAudio({
  url: pathToFileURL(pagePath).href,
  width: 1080,
  height: 1920,
  durationSec: 6,
  fps: 30,
  outPath,
});
const elapsed = ((Date.now() - started) / 1000).toFixed(1);

console.log("抓取结果:", {
  ...result,
  elapsedSec: Number(elapsed),
  sizeBytes: fs.statSync(outPath).size,
});

// 容器时长（ffmpeg -i 把信息打在 stderr 上）
const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", outPath], { encoding: "utf8" });
const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr ?? "");
if (duration) {
  const sec = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
  console.log(`WAV 时长: ${sec.toFixed(3)}s`);
}

// 响度：静音会得到 -91 dB 或 -inf
const vol = spawnSync(
  ffmpeg,
  ["-hide_banner", "-i", outPath, "-af", "volumedetect", "-f", "null", "-"],
  { encoding: "utf8" },
);
const mean = /mean_volume:\s*(-?[\d.]+) dB/.exec(vol.stderr ?? "");
const max = /max_volume:\s*(-?[\d.]+) dB/.exec(vol.stderr ?? "");
console.log(`mean_volume: ${mean?.[1] ?? "?"} dB · max_volume: ${max?.[1] ?? "?"} dB`);

const ok =
  result.durationSec > 5.99 &&
  result.durationSec < 6.01 &&
  Number(max?.[1] ?? -999) > -20;
console.log(ok ? "✅ 页面音效已抓取，非静音且时长对齐" : "❌ 自检失败");
process.exit(ok ? 0 : 1);
