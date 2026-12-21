import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** Chrome / Edge 常见安装位置，按优先级探测 */
const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(os.homedir(), "AppData", "Local", "Google", "Chrome", "Application", "chrome.exe"),
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
];

export function resolveBrowserPath(): string {
  for (const candidate of BROWSER_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    "找不到 Chrome/Edge。请安装 Chrome，或用环境变量 CHROME_PATH 指向浏览器可执行文件。",
  );
}

export function resolveFfmpegPath(): string {
  return process.env.FFMPEG_PATH || "ffmpeg";
}

/** Next.js 开发服务器地址，可用 VIDEO_MCP_BASE_URL 覆盖 */
export function resolveBaseUrl(): string {
  return (process.env.VIDEO_MCP_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
}

/** 视频产物输出目录 */
export function resolveOutputDir(): string {
  const dir =
    process.env.VIDEO_MCP_OUTPUT_DIR || path.resolve(process.cwd(), "renders");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resolveWorkDir(): string {
  const dir =
    process.env.VIDEO_MCP_WORK_DIR || path.join(os.tmpdir(), "mcp-video");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 把不安全的文件名清洗成可落盘的 slug */
export function slugify(input: string): string {
  const cleaned = input
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned || `video-${Date.now()}`;
}
