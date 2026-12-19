// 用 examples/storyboard-30s.json 真跑一次 render_storyboard，用来给示例做验收
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const file = path.resolve("examples/storyboard-30s.json");
const plan = JSON.parse(fs.readFileSync(file, "utf8"));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});
const client = new Client({ name: "storyboard-example", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const t0 = Date.now();
const res = await client.callTool(
  { name: "render_storyboard", arguments: { ...plan, waitSec: 5 } },
  undefined,
  { timeout: 120000 },
);
const text = res.content?.[0]?.text ?? "";
console.log(text);
const m = /jobId[:：]\s*(sb[a-z0-9]+)/i.exec(text) ?? /任务 id：\s*(sb[a-z0-9]+)/i.exec(text);
if (!m) {
  console.log("成片已在本次调用里完成");
  process.exit(res.isError ? 1 : 0);
}
const jobId = m[1];

let last = "";
while (Date.now() - t0 < 20 * 60 * 1000) {
  await new Promise((r) => setTimeout(r, 15000));
  const cur = await client.callTool({ name: "get_render", arguments: { jobId } }, undefined, { timeout: 60000 });
  const t = cur.content?.[0]?.text ?? "";
  if (t !== last) {
    console.log(`[${Math.round((Date.now() - t0) / 1000)}s] ${t.split("\n")[0]}`);
    last = t;
  }
  if (/已完成|失败/.test(t)) {
    console.log(t);
    await client.close();
    process.exit(/失败/.test(t) ? 1 : 0);
  }
}
console.error("等待超时");
process.exit(1);
