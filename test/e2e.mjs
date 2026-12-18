// 端到端自测：真起一个 MCP 客户端，走 stdio 调工具，验证渲染链路
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});

const client = new Client({ name: "e2e", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();
console.log("工具：", tools.map((t) => t.name).join(", "));

const check = await client.callTool({ name: "check_dev_server", arguments: { page: "/render/demo" } });
console.log("\n[check]", check.content[0].text);

const still = await client.callTool(
  {
    name: "render_still",
    arguments: { page: "/render/demo", atSec: 2.5, name: "demo-still" },
  },
  undefined,
  { timeout: 120000 },
);
console.log("\n[still]", still.content[0].text);

// 异步任务模式：waitSec 很小，立刻拿 jobId，再轮询
const t0 = Date.now();
const submitted = await client.callTool(
  {
    name: "render_video",
    arguments: { page: "/render/demo", durationSec: 6, fps: 30, name: "demo", waitSec: 3 },
  },
  undefined,
  { timeout: 60000 },
);
const submittedText = submitted.content[0].text;
console.log("\n[submit]", submittedText);
const jobId =
  /jobId[:：]\s*([a-z0-9]+)/i.exec(submittedText)?.[1] ??
  /任务 id：\s*([a-z0-9]+)/i.exec(submittedText)?.[1];

let finalText = "";
if (jobId) {
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await client.callTool(
      { name: "get_render", arguments: { jobId } },
      undefined,
      { timeout: 30000 },
    );
    finalText = res.content[0].text;
    if (/已完成|失败/.test(finalText)) break;
  }
  console.log("\n[poll]", finalText);
  console.log(`(端到端 ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

const list = await client.callTool({ name: "list_renders", arguments: { limit: 5 } });
console.log("\n[list]", list.content[0].text);

await client.close();
