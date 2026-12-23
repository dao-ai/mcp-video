// render_video + 页面音效（Web Audio 合成）的端到端自检：
//   node test/page-audio-render.mjs
// 不给 durationSec，验证片长取自页面 window.__meta.durationSec，音轨来自页面离线渲染。
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const pagePath = path.resolve("test/pages/page-audio.html");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});
const client = new Client({ name: "page-audio-render", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const res = await client.callTool(
  {
    name: "render_video",
    arguments: {
      page: pagePath,
      name: "pageaudio-render",
      size: "vertical",
      fps: 30,
      pageAudio: true,
      idempotencyKey: `pageaudio-render-${Date.now()}`,
    },
    waitSec: 150,
  },
  undefined,
  { timeout: 180000 },
);

const text = res.content?.[0]?.text ?? "";
console.log(text);
const link = (res.content ?? []).find((c) => c.type === "resource_link");
if (!link) {
  console.error("❌ 没拿到成片链接");
  process.exit(1);
}
const file = decodeURIComponent(new URL(link.uri).pathname).replace(/^\//, "");

const probe = spawnSync(ffmpeg, ["-hide_banner", "-i", file], { encoding: "utf8" });
const streams = (probe.stderr ?? "").match(/Stream #\S+.*/g) ?? [];
const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr ?? "");
const sec = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : 0;
const vol = spawnSync(ffmpeg, ["-hide_banner", "-i", file, "-af", "volumedetect", "-f", "null", "-"], {
  encoding: "utf8",
});
const max = Number(/max_volume:\s*(-?[\d.]+) dB/.exec(vol.stderr ?? "")?.[1] ?? -999);

console.log("成片:", file);
console.log(`时长 ${sec.toFixed(2)}s · 音视频流 ${streams.length} 条`);
console.log(`max_volume ${max} dB`);

const ok =
  streams.some((s) => s.includes("Audio:")) &&
  max > -20 &&
  Math.abs(sec - 6) < 0.1 &&
  text.includes("页面音效");
console.log(ok ? "✅ render_video 页面音效 + 页面声明时长通过" : "❌ 自检失败");
await client.close();
process.exit(ok ? 0 : 1);
