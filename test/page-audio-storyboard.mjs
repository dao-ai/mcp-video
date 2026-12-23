// 分镜 + 分段页面音效的端到端自检：真起 MCP 客户端，走 stdio 调 render_storyboard
//   node test/page-audio-storyboard.mjs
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
const client = new Client({ name: "page-audio-storyboard", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const res = await client.callTool(
  {
    name: "render_storyboard",
    arguments: {
      page: pagePath,
      name: "pageaudio-storyboard",
      size: "landscape",
      fps: 30,
      idempotencyKey: `pageaudio-storyboard-${Date.now()}`,
      transition: "fade",
      transitionSec: 0.5,
      loudnorm: -14,
      segments: [
        { note: "开场", durationSec: 2, pageAudio: true },
        { note: "续段", durationSec: 2, pageAudio: true },
      ],
    },
    waitSec: 120,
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
console.log(`时长 ${sec.toFixed(2)}s · 流 ${streams.map((s) => s.split(":")[1].trim()).join(" / ")}`);
console.log(`max_volume ${max} dB`);

const hasAudio = streams.some((s) => s.includes("Audio:"));
const ok = hasAudio && max > -20 && Math.abs(sec - 3.5) < 0.15;
console.log(ok ? "✅ 分段页面音效 + 转场拼接通过（3.5s = 2+2-0.5）" : "❌ 自检失败");
await client.close();
process.exit(ok ? 0 : 1);
