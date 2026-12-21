// 提示词模板冒烟：起一个 MCP 客户端，确认 prompts 已注册且参数能正常渲染
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});

const client = new Client({ name: "prompts-smoke", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const { prompts } = await client.listPrompts();
console.log("提示词：", prompts.map((p) => p.name).join(", "));
if (prompts.length === 0) {
  console.error("❌ 没有注册任何提示词");
  process.exit(1);
}

const cases = [
  { name: "vertical_video", args: { topic: "AI 周报三件事", seconds: "12" } },
  { name: "storyboard_from_script", args: { script: "今天有三条 AI 新闻。第一条……", page: "/render/demo" } },
  {
    name: "render_template",
    args: {
      template: "news",
      title: "今日 AI 快报",
      subtitle: "三件重要进展",
      items: "新模型发布,开源工具更新,行业标准发布",
      accent: "#7c3aed",
      durationSec: "6",
      size: "vertical",
    },
  },
  { name: "quick_motion_html", args: { idea: "片头：标题从下往上滑入" } },
];

for (const c of cases) {
  const res = await client.getPrompt({ name: c.name, arguments: c.args });
  const text = res.messages?.[0]?.content?.text ?? "";
  if (text.length < 100) {
    console.error(`❌ ${c.name} 渲染结果异常：${text.slice(0, 80)}`);
    process.exit(1);
  }
  console.log(`\n[${c.name}] ${text.length} 字\n${text.split("\n").slice(0, 3).join("\n")}`);
}

const { resources } = await client.listResources();
console.log("\n资源：", resources.map((r) => r.uri).join(", "));

await client.close();
console.log("\n✅ 提示词冒烟通过");
