// 分镜批量出片测试：续切模式 + 多页模式（含混音/补静音）
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});
const client = new Client({ name: "sb", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

async function runStoryboard(label, args) {
  const t0 = Date.now();
  const res = await client.callTool({ name: "render_storyboard", arguments: args }, undefined, {
    timeout: 120000,
  });
  let text = res.content[0].text;
  console.log(`\n[${label}]`, text);
  const jobId = /jobId[:：]\s*([a-z0-9]+)/i.exec(text)?.[1] ?? /任务 id：\s*([a-z0-9]+)/i.exec(text)?.[1];
  if (jobId) {
    for (let i = 0; i < 90; i += 1) {
      await new Promise((r) => setTimeout(r, 2000));
      const poll = await client.callTool({ name: "get_render", arguments: { jobId } });
      text = poll.content[0].text;
      if (/已完成|失败/.test(text)) break;
    }
    console.log(`[${label} 结果]`, text);
  }
  console.log(`[${label}] 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  const file = /([A-Z]:\\[^\n]+\.mp4)/.exec(text)?.[1];
  return file;
}

// 1) 续切：同一个 6 秒动画切成 3 段各 2 秒
const a = await runStoryboard("续切 3×2s", {
  page: "/render/demo",
  name: "sb-continue",
  fps: 24,
  durationSec: undefined,
  segments: [
    { durationSec: 2, note: "开场" },
    { durationSec: 2, note: "主体" },
    { durationSec: 2, note: "收尾" },
  ],
  waitSec: 30,
});

// 2) 多页 + 混音：第一段带音轨，第二段内联 HTML 无音轨 → 自动补静音
const html = `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#111;color:#fff;font:700 80px system-ui">
<div id="b">第二幕</div><script>window.__seek=(ms)=>{document.getElementById("b").style.opacity=Math.min(1,ms/500)}</script>
</body></html>`;

const b = await runStoryboard("多页 2 段 + 混音", {
  name: "sb-multipage",
  fps: 24,
  size: "square",
  segments: [
    { page: "/render/demo", durationSec: 2, audioPath: path.resolve("test/Assets/tone.mp3"), note: "页面段+音轨" },
    { html, durationSec: 2, note: "内联段（补静音）" },
  ],
  waitSec: 30,
});

console.log("\n产出：", a, "\n     ", b);
await client.close();
