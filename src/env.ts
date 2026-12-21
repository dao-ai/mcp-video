import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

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

/**
 * 判断 `page` 是不是「磁盘上真实存在的本地文件」，是就返回它的 file:// URL。
 *
 * 起因：`page` 只有「路由 / 完整 URL / file:// 本地文件」三种合法写法，写 `./a.html`
 * 或 `E:\a\a.html` 会被当成路由拼到 BASE_URL 后面，静默渲染出一张 404 空白页。
 * 与其靠文档教人记住，不如在这里兜一层：能落到真实文件就直接当文件打开。
 *
 * 判定保守，避免把正常路由误当文件：
 * - 带 http(s)/file/data 协议的排除；
 * - 相对路径按 cwd 解析，绝对路径按原样；
 * - 必须 stat 到**普通文件**，且文件名带扩展名（`/render/demo` 这种无扩展名的路由不会被误判）；
 * - 目录、不存在的路径一律返回 undefined，交回原来的路由逻辑。
 */
export function resolveLocalPageFile(
  page: string,
  cwd: string = process.cwd(),
): string | undefined {
  if (!page) return undefined;
  if (/^(https?|file|data|about):/i.test(page)) return undefined;
  const base = path.basename(page);
  if (!base.includes(".")) return undefined; // 无扩展名：多半是路由（/render/demo）
  const absolute = path.isAbsolute(page) ? page : path.resolve(cwd, page);
  try {
    if (!fs.statSync(absolute).isFile()) return undefined;
  } catch {
    return undefined;
  }
  // pathToFileURL 会正确处理盘符、空格与中文
  return pathToFileURL(absolute).href;
}
