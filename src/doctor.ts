import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import {
  resolveBaseUrl,
  resolveBrowserPath,
  resolveFfmpegPath,
  resolveOutputDir,
  resolveWorkDir,
} from "./env.js";

export type CheckStatus = "ok" | "warn" | "fail";

export interface Check {
  /** 检查项名称 */
  title: string;
  status: CheckStatus;
  /** 实测到的具体事实（路径、版本号、数值） */
  detail: string;
  /** 出问题时怎么修 */
  hint?: string;
}

export interface DoctorReport {
  version: string;
  platform: string;
  setup: SetupGuide;
  checks: Check[];
  summary: { ok: number; warn: number; fail: number };
}

export interface SetupGuide {
  platform: "win32" | "darwin" | "linux" | "other";
  browser: string[];
  ffmpeg: string[];
  ffprobe: string[];
  node: string[];
}

export function getSetupGuide(platform = process.platform): SetupGuide {
  if (platform === "win32") {
    return {
      platform: "win32",
      browser: [
        "winget install --id Google.Chrome",
        "或者安装 Microsoft Edge：winget install --id Microsoft.Edge",
      ],
      ffmpeg: [
        "winget install --id Gyan.FFmpeg",
        "或者 choco install ffmpeg",
      ],
      ffprobe: ["ffprobe 随完整版 FFmpeg/Gyan 包一起安装"],
      node: ["winget install --id OpenJS.NodeJS.LTS"],
    };
  }
  if (platform === "darwin") {
    return {
      platform: "darwin",
      browser: [
        "brew install --cask google-chrome",
        "或者 brew install --cask microsoft-edge",
      ],
      ffmpeg: ["brew install ffmpeg"],
      ffprobe: ["ffprobe 随 brew ffmpeg 包一起安装"],
      node: ["brew install node@20"],
    };
  }
  if (platform === "linux") {
    return {
      platform: "linux",
      browser: [
        "Ubuntu/Debian：sudo apt-get install -y chromium-browser",
        "也可安装 Google Chrome；或设置 CHROME_PATH 指向 chromium",
      ],
      ffmpeg: ["Ubuntu/Debian：sudo apt-get install -y ffmpeg"],
      ffprobe: ["ffprobe 随 apt ffmpeg 包一起安装"],
      node: ["使用 Node 20+：nvm install 20 或发行版对应包"],
    };
  }
  return {
    platform: "other",
    browser: ["安装 Chrome 或 Chromium，并用 CHROME_PATH 指向可执行文件"],
    ffmpeg: ["安装 ffmpeg，并确保它在 PATH 或用 FFMPEG_PATH 指向"],
    ffprobe: ["可选：安装 ffprobe；本服务无需它才能出片"],
    node: ["安装 Node.js 20 或更高版本"],
  };
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCmd(cmd: string, args: string[], timeoutMs = 8000): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (err) {
      resolve({ code: null, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
      return;
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill();
        resolve({ code: null, stdout, stderr: `${stderr}\n（超时 ${timeoutMs}ms）` });
      }
    }, timeoutMs);
    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: String(err.message ?? err) });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** 目录是否真的写得进去（mkdir 成功不代表有写权限，比如只读盘） */
function checkWritableDir(dir: string, label: string): Check {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    return {
      title: label,
      status: "fail",
      detail: `${dir} 无法创建：${err instanceof Error ? err.message : String(err)}`,
      hint: "换一个可写目录，用对应的 VIDEO_MCP_* 环境变量覆盖。",
    };
  }
  const probe = path.join(dir, `.doctor-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe, { force: true });
  } catch (err) {
    return {
      title: label,
      status: "fail",
      detail: `${dir} 不可写：${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let freeNote = "";
  try {
    // statfs/statfsSync 的类型在各版本 @types/node 里不一致，这里按鸭子类型取
    const st: { bavail: number; bsize: number } | undefined = (fs as unknown as {
      statfsSync?: (p: string) => { bavail: number; bsize: number };
    }).statfsSync?.(dir);
    if (st) {
      const freeGb = (st.bavail * st.bsize) / 1024 ** 3;
      freeNote = ` · 剩余 ${freeGb.toFixed(1)} GB`;
      if (freeGb < 2) {
        return {
          title: label,
          status: "warn",
          detail: `${dir} 可写${freeNote}，空间偏紧（一部长片中间帧能吃掉几个 GB）`,
          hint: "清掉旧成片或换到空间更大的盘。",
        };
      }
    }
  } catch {
    /* 拿不到磁盘信息不算问题 */
  }
  return { title: label, status: "ok", detail: `${dir} 可写${freeNote}` };
}

function checkBrowser(): Check {
  try {
    const browser = resolveBrowserPath();
    return { title: "浏览器（逐帧截图用）", status: "ok", detail: browser };
  } catch (err) {
    const setup = getSetupGuide();
    return {
      title: "浏览器（逐帧截图用）",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      hint: `${setup.browser.join("；")}。或用 CHROME_PATH 指向浏览器可执行文件。`,
    };
  }
}

async function checkFfmpeg(): Promise<{ checks: Check[]; filters: string[] }> {
  const bin = resolveFfmpegPath();
  const checks: Check[] = [];
  const version = await runCmd(bin, ["-hide_banner", "-version"]);
  const spawnFailed = version.code === null && /ENOENT|not found|找不到|cannot find/i.test(version.stderr);
  if (spawnFailed) {
    const setup = getSetupGuide();
    checks.push({
      title: "ffmpeg",
      status: "fail",
      detail: `跑不起来：${bin}（${version.stderr.split("\n")[0].trim()}）`,
      hint: `${setup.ffmpeg.join("；")}。或用 FFMPEG_PATH 指向可执行文件。`,
    });
    return { checks, filters: [] };
  }
  const firstLine = (version.stdout || version.stderr).split("\n")[0].trim();
  if (!/^ffmpeg version/i.test(firstLine)) {
    checks.push({
      title: "ffmpeg",
      status: "fail",
      detail: `可疑版本输出：${firstLine || "空"}`,
      hint: "确认 `FFMPEG_PATH` 指向真正的 ffmpeg，而不是别的同名程序。",
    });
    return { checks, filters: [] };
  }
  checks.push({ title: "ffmpeg", status: "ok", detail: `${bin} · ${firstLine.slice(0, 90)}` });

  const list = await runCmd(bin, ["-hide_banner", "-filters"], 15000);
  const filterText = `${list.stdout}\n${list.stderr}`;
  const want = [
    { name: "subtitles", why: "字幕烧录" },
    { name: "ass", why: "ASS 字幕" },
    { name: "xfade", why: "转场" },
    { name: "acrossfade", why: "转场音频交叉淡化" },
    { name: "amix", why: "配乐混音" },
    { name: "drawtext", why: "合规角标" },
  ];
  const missing = want.filter((w) => !new RegExp(`\\s${w.name}\\s`).test(filterText));
  if (missing.length === 0) {
    checks.push({
      title: "ffmpeg 滤镜",
      status: "ok",
      detail: want.map((w) => w.name).join(" / ") + " 都在",
    });
  } else {
    checks.push({
      title: "ffmpeg 滤镜",
      status: missing.some((m) => m.name !== "subtitles" && m.name !== "ass") ? "fail" : "warn",
      detail: `缺少：${missing.map((m) => `${m.name}（${m.why}）`).join("、")}`,
      hint: "换一个带 libass 的完整版 ffmpeg（gyan.dev 的 full build 即可）。",
    });
  }

  const encoders = await runCmd(bin, ["-hide_banner", "-encoders"], 15000);
  const encText = `${encoders.stdout}\n${encoders.stderr}`;
  const encMissing = [
    { name: "libx264", why: "H.264 编码" },
    { name: "aac", why: "音频编码" },
  ].filter((e) => !new RegExp(`\\s${e.name}\\s`).test(encText));
  checks.push(
    encMissing.length === 0
      ? { title: "ffmpeg 编码器", status: "ok", detail: "libx264 / aac 都在" }
      : {
          title: "ffmpeg 编码器",
          status: "fail",
          detail: `缺少：${encMissing.map((e) => `${e.name}（${e.why}）`).join("、")}`,
          hint: "换完整版 ffmpeg；只缺 x264 时可考虑 h264_nvenc，但本服务默认走 libx264。",
        },
  );

  // 透明底 webm 只认 VP9 alpha + Opus，缺了这两个 transparent 直接跑不起来，单列一项
  const alphaMissing = [
    { name: "libvpx-vp9", why: "透明底视频" },
    { name: "libopus", why: "webm 音轨" },
  ].filter((e) => !new RegExp(`\\s${e.name}\\s`).test(encText));
  checks.push(
    alphaMissing.length === 0
      ? { title: "透明底编码器", status: "ok", detail: "libvpx-vp9 / libopus 都在" }
      : {
          title: "透明底编码器",
          status: "warn",
          detail: `缺少：${alphaMissing.map((e) => `${e.name}（${e.why}）`).join("、")}`,
          hint: "不渲透明底可以忽略；要渲就换带 libvpx 的完整版 ffmpeg（gyan / BtbN full build）。",
        },
  );

  checks.push({
    title: "HEVC Alpha 编码",
    status: "warn",
    detail: "当前环境没有经过验证的 HEVC alpha 输出链路",
    hint: "不要把普通 HEVC MP4 当透明片；透明底请使用 webm（VP9 alpha）。",
  });

  return { checks, filters: want.map((w) => w.name) };
}

async function checkFfprobe(): Promise<Check> {
  const probe = process.env.FFPROBE_PATH || "ffprobe";
  const r = await runCmd(probe, ["-hide_banner", "-version"], 5000);
  const line = (r.stdout || r.stderr).split("\n")[0].trim();
  if (/^ffprobe version/i.test(line)) {
    return { title: "ffprobe", status: "ok", detail: `${probe} · ${line.slice(0, 80)}` };
  }
  const setup = getSetupGuide();
  return {
    title: "ffprobe",
    status: "warn",
    detail: "没找到 ffprobe（本服务不依赖它，时长是靠 ffmpeg 读容器头算的）",
    hint: `${setup.ffprobe.join("；")}；不影响出片。`,
  };
}

async function checkDevServer(): Promise<Check> {
  const base = resolveBaseUrl();
  try {
    const res = await fetch(base, { signal: AbortSignal.timeout(4000) });
    if (res.ok || res.status < 500) {
      return { title: "页面服务", status: "ok", detail: `${base} · HTTP ${res.status}` };
    }
    return {
      title: "页面服务",
      status: "warn",
      detail: `${base} 有响应但状态码 ${res.status}`,
      hint: "页面服务可能在编译或报错，先在浏览器打开这个地址看看。",
    };
  } catch (err) {
    return {
      title: "页面服务",
      status: "warn",
      detail: `${base} 连不上（${err instanceof Error ? err.message.split("\n")[0] : String(err)}）`,
      hint:
        "只出内联 HTML（html 参数）时不需要它；要渲项目页面就先 npm run dev，" +
        "或用 VIDEO_MCP_BASE_URL 指向已部署的地址。",
    };
  }
}

function checkJobRecords(workDir: string): Check {
  const dir = path.join(workDir, "jobs");
  try {
    const names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
    if (names.length === 0) return { title: "任务记录", status: "ok", detail: `${dir} 空` };
    let oldest = Date.now();
    for (const n of names) {
      const stat = fs.statSync(path.join(dir, n), { throwIfNoEntry: false });
      if (stat && stat.mtimeMs < oldest) oldest = stat.mtimeMs;
    }
    const ageDays = Math.round((Date.now() - oldest) / 86400000);
    return {
      title: "任务记录",
      status: "ok",
      detail: `${names.length} 条，最老 ${ageDays} 天前（启动时自动清理 14 天前的）`,
    };
  } catch {
    return { title: "任务记录", status: "ok", detail: `${dir} 还没生成（首次启动时创建）` };
  }
}

/**
 * 环境自检：把「跑不起来」的坑一次性摊开，别等出片到一半才报错。
 * 只读不写（除各目录的临时探针文件），可以随时在线上机器跑。
 */
export async function runDoctor(version: string): Promise<DoctorReport> {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const checks: Check[] = [];
  const setup = getSetupGuide();

  checks.push({
    title: "Node.js",
    status: nodeMajor >= 20 ? "ok" : "fail",
    detail: `${process.version} · ${process.platform}/${process.arch}`,
    hint: nodeMajor >= 20 ? undefined : getSetupGuide().node.join("；"),
  });

  const ff = await checkFfmpeg();
  checks.push(...ff.checks);
  checks.push(await checkFfprobe());
  checks.push(checkBrowser());

  try {
    checks.push(checkWritableDir(resolveOutputDir(), "成片输出目录"));
  } catch (err) {
    checks.push({
      title: "成片输出目录",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    const workDir = resolveWorkDir();
    checks.push(checkWritableDir(workDir, "临时帧目录"));
    checks.push(checkJobRecords(workDir));
  } catch (err) {
    checks.push({
      title: "临时帧目录",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  checks.push(await checkDevServer());

  const rawConcurrency = process.env.VIDEO_MCP_MAX_CONCURRENCY;
  const concurrency = Number(rawConcurrency ?? 1);
  const concurrencyOk = Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 8;
  checks.push({
    title: "并发上限",
    status: concurrencyOk ? "ok" : "warn",
    detail: concurrencyOk
      ? `${concurrency}${rawConcurrency ? "（来自 VIDEO_MCP_MAX_CONCURRENCY）" : "（默认）"}`
      : `取值不合法：${rawConcurrency}，实际按 1 跑`,
    hint: concurrencyOk ? undefined : "写 1–8 的整数，1 最稳（采集和编码都吃满 CPU）。",
  });

  const summary = {
    ok: checks.filter((c) => c.status === "ok").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
  };

  return {
    version,
    platform: `${os.platform()} ${os.release()} · ${os.cpus().length} 核 · ${(os.totalmem() / 1024 ** 3).toFixed(1)} GB 内存`,
    setup,
    checks,
    summary,
  };
}

/** 人读版报告：一屏看完，失败的项带修复建议 */
export function formatDoctorReport(report: DoctorReport): string {
  const icon = { ok: "✅", warn: "⚠️ ", fail: "❌" } as const;
  const lines = [
    `mcp-video ${report.version} · ${report.platform}`,
    "",
    ...report.checks.map((c) => {
      const head = `${icon[c.status]} ${c.title}：${c.detail}`;
      return c.hint && c.status !== "ok" ? `${head}\n      ↳ ${c.hint}` : head;
    }),
    "",
    report.summary.fail > 0
      ? `结论：${report.summary.fail} 项不可用，${report.summary.warn} 项要留意 —— 先修 ❌ 再出片。`
      : report.summary.warn > 0
        ? `结论：能出片，${report.summary.warn} 项要留意（不阻塞）。`
        : `结论：${report.summary.ok} 项全通过，可以直接出片。`,
  ];
  if (report.summary.fail > 0 || report.summary.warn > 0) {
    lines.push(
      "",
      "跨平台修复命令（不自动执行）：",
      `  浏览器：${report.setup.browser.join("；")}`,
      `  FFmpeg：${report.setup.ffmpeg.join("；")}`,
      `  ffprobe：${report.setup.ffprobe.join("；")}`,
      `  Node.js：${report.setup.node.join("；")}`,
    );
  }
  return lines.join("\n");
}

