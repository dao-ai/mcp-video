// CI 冒烟：不依赖 Next.js 站点，用内联 HTML 走完「采集→编码→取回」全链路
// 需要本机 Chrome 与 ffmpeg（self-hosted runner）
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const fail = (msg) => {
  console.error(`❌ ${msg}`);
  process.exit(1);
};

const html = `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b1020;color:#fff;font:700 64px system-ui">
<div id="b">CI 冒烟</div>
<script>
  window.__seek = (ms) => {
    const p = Math.min(1, ms / 1000);
    const b = document.getElementById("b");
    b.style.opacity = p;
    b.style.transform = "translateY(" + (1 - p) * 40 + "px)";
    b.style.color = "hsl(" + (200 + 120 * p) + " 90% 72%)";
  };
</script></body></html>`;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve("dist/index.js")],
  stderr: "inherit",
});
const client = new Client({ name: "ci-smoke", version: "0.0.1" }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name);
for (const required of ["render_video", "render_video_task", "render_storyboard", "render_still", "get_render", "resume_render", "import_generation", "publish_douyin"]) {
  if (!names.includes(required)) fail(`工具缺失：${required}`);
}
console.log(`✅ 工具清单完整：${names.join(", ")}`);

const dryRun = await client.callTool(
  {
    name: "render_video",
    arguments: {
      html,
      durationSec: 1,
      fps: 12,
      size: "square",
      name: "ci-dry-run",
      dryRun: true,
    },
  },
  undefined,
  { timeout: 30_000 },
);
const dryRunText = dryRun.content?.[0]?.text ?? "";
if (!/未创建任务/.test(dryRunText)) fail("dryRun 未按预估模式返回");
if (!dryRun.structuredContent?.dryRun) fail("dryRun 缺少 structuredContent");

const rejected = await client.callTool(
  {
    name: "render_video",
    arguments: {
      html,
      durationSec: 1,
      fps: 30,
      size: "square",
      name: "ci-budget",
      budgetSeconds: 1,
    },
  },
  undefined,
  { timeout: 30_000 },
);
if (!rejected.isError) fail("预算超限没有返回 isError");
if (!/预算不足/.test(rejected.content?.[0]?.text ?? "")) fail("预算拒绝文案异常");
console.log("✅ dry-run 与预算拒绝通过");

const res = await client.callTool(
  {
    name: "render_video",
    arguments: {
      html,
      durationSec: 1,
      fps: 12,
      size: "square",
      name: "ci-smoke",
      waitSec: 180,
      idempotencyKey: `ci-smoke-${Date.now()}`,
    },
  },
  undefined,
  { timeout: 300_000 },
);
const text = res.content?.[0]?.text ?? "";
console.log(text);

if (res.isError) fail("render_video 返回错误");
if (!/已完成/.test(text)) fail("渲染未在等待时间内完成");

const file = /((?:[A-Za-z]:\\|\/)[^\n]+\.mp4)/.exec(text)?.[1];
if (!file) fail("回执里没有成片路径");
if (!fs.existsSync(file)) fail(`成片不存在：${file}`);
const sizeMB = fs.statSync(file).size / 1024 / 1024;
if (sizeMB < 0.005) fail(`成片体积异常：${sizeMB.toFixed(3)} MB`);

const duration = Number(
  execFileSync("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=nw=1:nk=1",
    file,
  ])
    .toString()
    .trim(),
);
if (!Number.isFinite(duration) || Math.abs(duration - 1) > 0.2) {
  fail(`成片时长异常：${duration}s（期望 1s）`);
}

const link = res.content?.find((c) => c.type === "resource_link");
if (!link) fail("缺少 resource_link 结果项");

console.log(`✅ 链路通过：${duration.toFixed(2)}s / ${sizeMB.toFixed(2)} MB / 12 帧`);

const rerenderJobId = /任务 ([a-z0-9]+)/i.exec(text)?.[1] ??
  /任务 id[:：]\s*([a-z0-9]+)/i.exec(text)?.[1];
if (rerenderJobId) {
  const rerender = await client.callTool(
    {
      name: "rerender_asset",
      arguments: {
        jobId: rerenderJobId,
        dryRun: true,
        overrides: { name: "ci-rerender-preview" },
      },
    },
    undefined,
    { timeout: 60_000 },
  );
  if (rerender.isError) fail("rerender_asset dryRun 返回错误");
  if (!rerender.structuredContent?.recipe) fail("rerender_asset 缺少复刻 recipe");
  console.log("✅ 资产复刻预估通过");
}

// MCP Task 进程内渲染冒烟：验证 render_video_task 不再 spawn dist/index.js 子进程。
// 旧实现在 cwd 下缺 dist 时会失败；新实现直接进程内复用渲染核心。
const taskStream = client.experimental.tasks.callToolStream(
  {
    name: "render_video_task",
    arguments: {
      html,
      durationSec: 1,
      fps: 12,
      size: "square",
      name: "ci-task",
      idempotencyKey: `ci-task-${Date.now()}`,
    },
  },
  undefined,
  { timeout: 180_000 },
);
let taskCreated = false;
let taskResult = null;
for await (const message of taskStream) {
  if (message.type === "taskCreated") {
    taskCreated = true;
    if (message.task?.status !== "working" && message.task?.status !== "input_required") {
      fail(`taskCreated 状态异常：${message.task?.status}`);
    }
  } else if (message.type === "result") {
    taskResult = message.result;
  } else if (message.type === "error") {
    fail(`MCP Task 返回错误：${message.error?.message ?? "unknown"}`);
  }
}
if (!taskCreated) fail("render_video_task 没有创建 MCP Task");
if (!taskResult) fail("render_video_task 没有返回最终结果");
if (taskResult.isError) fail(`render_video_task 结果失败：${taskResult.content?.[0]?.text ?? ""}`);
const taskText = taskResult.content?.[0]?.text ?? "";
if (!/已完成/.test(taskText)) fail(`render_video_task 未完成渲染：${taskText}`);
// 逐行找绝对路径（Windows 反斜杠 / POSIX 正斜杠都支持），比整段正则更稳
const taskFile = taskText
  .split("\n")
  .map((line) => line.trim())
  .find(
    (line) =>
      (/^[A-Za-z]:[\\/]/.test(line) || line.startsWith("/")) &&
      line.endsWith(".mp4") &&
      fs.existsSync(line),
  );
if (!taskFile) fail(`render_video_task 成片不存在，回执：${taskText}`);
fs.rmSync(taskFile, { force: true });
console.log("✅ MCP Task 进程内渲染通过");

fs.rmSync(file, { force: true });
await client.close();
