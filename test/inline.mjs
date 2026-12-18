// 快速验证内联 HTML 出片（file:// 路径）
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});
const client = new Client({ name: "inline", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const html = `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b1020;color:#fff;font-family:system-ui">
<div id="box" style="font-size:72px;font-weight:700">内联 HTML 出片</div>
<script>
  window.__seek = (ms) => {
    const p = ms / 2000;
    const box = document.getElementById("box");
    box.style.opacity = Math.min(1, p * 2);
    box.style.transform = "translateY(" + (1 - Math.min(1, p * 2)) * 60 + "px)";
    box.style.color = "hsl(" + (200 + 120 * p) + " 90% 70%)";
  };
</script></body></html>`;

const res = await client.callTool(
  { name: "render_video", arguments: { html, durationSec: 2, fps: 15, name: "inline-test", size: "square" } },
  undefined,
  { timeout: 180000 },
);
console.log("[inline]", res.content[0].text);
await client.close();
