#!/usr/bin/env node
/**
 * 发布包：把成片 + 封面 + 标题文案 + 标签 + 上传清单打成一个文件夹（可选 zip）。
 * 目的：没有发布接口的平台（抖音/视频号），手动上传时不用现写文案。
 *
 * 用法：
 *   node scripts/publish-pack.mjs --video renders/x-dy.mp4 --cover renders/x-cover.png --date 2026-12-18
 *   node scripts/publish-pack.mjs --video ... --platform douyin|shipinhao --zip
 * 退出码：0 成功；2 参数/数据缺失；4 打包失败
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};

const video = flag("video");
const cover = flag("cover");
const date = flag("date") || new Date().toISOString().slice(0, 10);
const platform = flag("platform") || "douyin";
const wantZip = Boolean(flag("zip", false));

if (!video || video === true || !fs.existsSync(video)) {
  console.error("缺少有效的 --video");
  process.exit(2);
}

const brief = JSON.parse(fs.readFileSync(path.join("data", "brief-latest.json"), "utf8"));
const sections = brief.sections ?? [];

const clean = (s) =>
  String(s ?? "")
    .replace(/[…]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

// 标题：抖音限 30 字，太长就从第一个逗号处断
const titleSeed = clean(brief.title);
const cutTitle = (t, max = 30) => {
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const idx = Math.max(head.lastIndexOf("，"), head.lastIndexOf("；"));
  return idx > 8 ? head.slice(0, idx) : head;
};
const title = cutTitle(titleSeed);

// 标签：品牌 + 固定垂类 + 当天主题里出现的关键实体
const ENTITY_TAGS = [
  ["英伟达", "英伟达"],
  ["GPU", "GPU"],
  ["美光", "存储芯片"],
  ["内存", "存储芯片"],
  ["OpenAI", "OpenAI"],
  ["谷歌", "谷歌"],
  ["微软", "微软"],
  ["苹果", "苹果"],
  ["国产", "国产大模型"],
  ["具身", "具身智能"],
  ["开源", "开源模型"],
  ["芯片", "芯片"],
];
const head = sections.map((s) => s.heading).join(" ");
const entityTags = [...new Set(ENTITY_TAGS.filter(([k]) => head.includes(k) || titleSeed.includes(k)).map(([, v]) => v))];
const tags = [...new Set(["AI", "人工智能", "科技资讯", "机枢漫笔", ...entityTags])].slice(0, 8);

const listLines = sections.map((s) => `${s.n}️⃣ ${clean(s.heading)}`).join("\n");
const point = clean(sections[0]?.point ?? brief.lead ?? "");
const closing = clean(brief.closing ?? "");

const desc = [
  point,
  "",
  listLines,
  "",
  closing ? `我的一点判断：${closing}` : "",
  "",
  "每天 10 点更新，AI 圈的动静一次讲清楚。",
  "",
  tags.map((t) => `#${t}`).join(" "),
]
  .filter((line) => line !== undefined)
  .join("\n")
  .replace(/\n{3,}/g, "\n\n")
  .trim();

const platformNote =
  platform === "douyin"
    ? [
        "抖音（创作者中心 → 发布视频）",
        "",
        "1. 上传 `video.mp4`（已控制在 1 分钟以内，未认证号也能发）",
        "2. 标题框粘贴 `title.txt` 的内容（≤30 字，已卡好）",
        "3. 简介框粘贴 `desc.txt`（含话题标签，末尾标签别删）",
        "4. 封面：选「上传封面」，用 `cover.png`（1080×1920）",
        "5. 位置、合集可留空；如需挂合集选「机枢日报」",
        "6. 发布前预览一遍字幕是否被系统 UI 遮挡——底部安全区已留 170px",
      ]
    : [
        "视频号（助手 → 发表动态 → 视频）",
        "",
        "1. 上传 `video.mp4`",
        "2. 描述栏粘贴 `desc.txt`（视频号不支持 # 话题，可删掉末尾标签行）",
        "3. 封面用 `cover.png`",
      ];

const readme = [
  `# 发布包 · ${date}`,
  "",
  `- 成片：\`video.mp4\`（${(fs.statSync(video).size / 1048576).toFixed(2)} MB）`,
  `- 封面：${cover && fs.existsSync(cover) ? "`cover.png`（1080×1920）" : "无"}`,
  `- 标题：${title}`,
  `- 标签：${tags.map((t) => `#${t}`).join(" ")}`,
  "",
  "## 上传步骤",
  "",
  ...platformNote,
  "",
  "## 文案预览",
  "",
  "```",
  desc,
  "```",
  "",
].join("\n");

const outDir = path.resolve("publish", `${date}-${platform}`);
if (fs.existsSync(outDir)) fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

fs.copyFileSync(video, path.join(outDir, "video.mp4"));
const coverOk = Boolean(cover && cover !== true && fs.existsSync(cover));
if (coverOk) {
  fs.copyFileSync(cover, path.join(outDir, "cover.png"));
} else {
  console.error(`⚠ 封面没找到（--cover ${cover ?? "未传"}），包里不会有封面`);
}
fs.writeFileSync(path.join(outDir, "title.txt"), `${title}\n`, "utf8");
fs.writeFileSync(path.join(outDir, "desc.txt"), `${desc}\n`, "utf8");
fs.writeFileSync(path.join(outDir, "发布说明.md"), readme, "utf8");

let zipPath = null;
if (wantZip) {
  zipPath = `${outDir}.zip`;
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-Command", `Compress-Archive -Path '${outDir}\\*' -DestinationPath '${zipPath}' -Force`],
    { encoding: "utf8" },
  );
  if (r.status !== 0) {
    console.error(`压缩失败：${(r.stderr || r.stdout || "").trim()}`);
    process.exit(4);
  }
}

console.log(
  JSON.stringify(
    {
      ok: true,
      date,
      platform,
      dir: outDir,
      zip: zipPath,
      title,
      titleLength: title.length,
      tags,
      files: (await fsp.readdir(outDir)).sort(),
    },
    null,
    2,
  ),
);
