import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { resolveBrowserPath, resolveFfmpegPath } from "./env.js";

export type FrameFormat = "jpeg" | "png";

/** 任务被取消时抛这个，调用方据此区分"失败"和"用户主动取消" */
export class CancelledError extends Error {
  constructor(message = "任务已取消") {
    super(message);
    this.name = "CancelledError";
  }
}

export function isCancelled(err: unknown): boolean {
  return err instanceof CancelledError || (err instanceof Error && err.name === "CancelledError");
}

/** 每个帧/每个子进程之间检查一次，取消能在一两帧内生效 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

export interface CaptureOptions {
  /** 目标页面地址（http 或 file://） */
  url: string;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  /** 帧图片输出目录（会被清空重建） */
  framesDir: string;
  /** 帧图片格式，jpeg 比 png 快 5 倍左右 */
  frameFormat?: FrameFormat;
  /** jpeg 质量 80-100，默认 96 */
  jpegQuality?: number;
  /** 并行采集页面数 1-4，默认 1（本机实测多页并行反而更慢） */
  workers?: number;
  /** 等待这个选择器出现后再开拍 */
  waitSelector?: string;
  /** 页面加载与首帧就绪的超时时间 */
  readyTimeoutMs?: number;
  /** 以下选择器在开拍前隐藏（默认隐藏 Next.js 开发浮标） */
  hideSelectors?: string[];
  /** 起始时间偏移，便于从动画中段开拍 */
  startOffsetSec?: number;
  /** 取消信号：中止后最多再跑完当前帧就退出，浏览器在 finally 里关掉 */
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

export interface CaptureResult {
  frames: number;
  ext: "jpg" | "png";
}

export interface EncodeOptions {
  framesDir: string;
  ext: "jpg" | "png";
  fps: number;
  outputPath: string;
  crf?: number;
  audioPath?: string;
  audioVolume?: number;
  /** 背景音乐（循环铺满全片，与人声混成单轨） */
  bgmPath?: string;
  /** 背景音乐线性增益，默认 0.12（约 -18dB） */
  bgmVolume?: number;
  /** 没有音轨但需要统一音频流时，补一条等长静音（分段拼接时用） */
  silenceSec?: number;
  /** 强制截到精确时长，避免 AAC 帧填充导致分段时长累积漂移 */
  trimSec?: number;
  /**
   * 要烧进画面的 ASS 字幕文件（绝对路径）。
   * 调用方需保证文件名是纯 ASCII 且不含空格/逗号：这里以文件所在目录为 cwd
   * 调用 ffmpeg，只把文件名写进 filtergraph，绕开 Windows 盘符冒号的转义问题。
   */
  subtitleFile?: string;
  /** 取消信号：中止时直接杀掉 ffmpeg 子进程 */
  signal?: AbortSignal;
}

/** 注入到页面里的"时钟控制"：把所有动画/视频定位到任意时刻，实现逐帧可复现 */
const SEEK_HOOK = () => {
  const w = window as unknown as {
    __seek?: (tMs: number) => void;
    __mcpSeek?: (tMs: number) => void;
  };
  w.__mcpSeek = (tMs: number) => {
    if (typeof w.__seek === "function") {
      try {
        w.__seek(tMs);
      } catch (err) {
        console.warn("[mcp-video] __seek 抛出异常", err);
      }
    }
    const anims = (document as Document & { getAnimations?: () => Animation[] })
      .getAnimations?.();
    if (anims) {
      for (const anim of anims) {
        try {
          anim.pause();
          anim.currentTime = tMs;
        } catch {
          /* 某些动画不可定位，忽略 */
        }
      }
    }
    for (const video of Array.from(document.querySelectorAll("video"))) {
      try {
        video.pause();
        video.currentTime = tMs / 1000;
      } catch {
        /* 视频元数据未就绪时忽略 */
      }
    }
  };
};

const FREEZE_STYLE = `
  html, body { overflow: hidden !important; }
  * { caret-color: transparent !important; cursor: none !important; }
  ::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
  nextjs-portal, [data-nextjs-toast], [data-next-badge-root], #__next-build-watcher { display: none !important; }
`;

async function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    executablePath: resolveBrowserPath(),
    headless: true,
    args: [
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--font-render-hinting=none",
      "--disable-lcd-text",
      "--disable-dev-shm-usage",
      "--allow-file-access-from-files",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  });
}

async function preparePage(
  browser: Browser,
  opts: Pick<
    CaptureOptions,
    "url" | "width" | "height" | "waitSelector" | "readyTimeoutMs" | "hideSelectors"
  >,
): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width: opts.width, height: opts.height },
    deviceScaleFactor: 1,
    reducedMotion: "no-preference",
  });

  const timeout = opts.readyTimeoutMs ?? 45_000;
  await page.goto(opts.url, { waitUntil: "networkidle", timeout });

  if (opts.waitSelector) {
    await page.waitForSelector(opts.waitSelector, { timeout, state: "visible" });
  }

  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      Array.from(document.images)
        .filter((img) => !img.complete)
        .map(
          (img) =>
            new Promise<void>((resolve) => {
              img.addEventListener("load", () => resolve(), { once: true });
              img.addEventListener("error", () => resolve(), { once: true });
            }),
        ),
    );
  });

  await page.addStyleTag({ content: FREEZE_STYLE }).catch(() => undefined);

  if (opts.hideSelectors?.length) {
    const selectors = opts.hideSelectors.join(",");
    await page
      .addStyleTag({ content: `${selectors} { display: none !important; }` })
      .catch(() => undefined);
  }

  await page.evaluate(SEEK_HOOK);
  return page;
}

/** 逐帧定位 + 截图。多页面轮流分摊帧号，同一时刻只被一个页面渲染 */
export async function captureFrames(opts: CaptureOptions): Promise<CaptureResult> {
  const total = Math.max(1, Math.round(opts.durationSec * opts.fps));
  const offsetMs = Math.round((opts.startOffsetSec ?? 0) * 1000);
  const format: FrameFormat = opts.frameFormat ?? "jpeg";
  const ext = format === "jpeg" ? "jpg" : "png";
  const workerCount = Math.min(Math.max(opts.workers ?? 1, 1), 4, total);

  await fs.rm(opts.framesDir, { recursive: true, force: true });
  await fs.mkdir(opts.framesDir, { recursive: true });

  const browser = await launchBrowser();
  let done = 0;

  try {
    const pages = await Promise.all(
      Array.from({ length: workerCount }, () => preparePage(browser, opts)),
    );

    const worker = async (page: Page, workerIndex: number) => {
      for (let i = workerIndex; i < total; i += workerCount) {
        throwIfAborted(opts.signal);
        const tMs = offsetMs + Math.round((i * 1000) / opts.fps);
        await page.evaluate(async (t: number) => {
          (window as unknown as { __mcpSeek: (v: number) => void }).__mcpSeek(t);
          // 等两帧，让 React 状态更新与浏览器合成都落地
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
        }, tMs);

        await page.screenshot({
          path: path.join(opts.framesDir, `${String(i + 1).padStart(6, "0")}.${ext}`),
          type: format,
          ...(format === "jpeg" ? { quality: opts.jpegQuality ?? 90 } : {}),
          animations: "allow",
          scale: "css",
          caret: "hide",
        });

        done += 1;
        opts.onProgress?.(done, total);
      }
    };

    await Promise.all(pages.map((page, index) => worker(page, index)));
    return { frames: total, ext };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** 只截一帧静图，用来给用户确认画面 */
export async function captureStill(
  opts: Omit<CaptureOptions, "durationSec" | "fps" | "framesDir"> & { outPath: string },
  atSec: number,
): Promise<string> {
  const browser = await launchBrowser();
  try {
    const page = await preparePage(browser, opts);
    await page.evaluate(async (t: number) => {
      (window as unknown as { __mcpSeek: (v: number) => void }).__mcpSeek(t);
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    }, Math.round(atSec * 1000));
    await fs.mkdir(path.dirname(opts.outPath), { recursive: true });
    await page.screenshot({ path: opts.outPath, type: "png", animations: "allow", caret: "hide" });
    return opts.outPath;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/**
 * 读页面自己声明的成片时长（`window.__meta.durationSec` 或 `window.__durationSec`）。
 * 供命令行在 --duration auto 时使用，让页面成为时长的唯一真相。
 */
export async function probePageDuration(
  opts: Pick<CaptureOptions, "url" | "width" | "height" | "waitSelector" | "readyTimeoutMs" | "hideSelectors">,
): Promise<number | undefined> {
  const browser = await launchBrowser();
  try {
    const page = await preparePage(browser, opts);
    const value = await page.evaluate(() => {
      const w = window as unknown as {
        __meta?: { durationSec?: number };
        __durationSec?: number;
      };
      return w.__meta?.durationSec ?? w.__durationSec;
    });
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; signal?: AbortSignal } = {},
): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new CancelledError());
      return;
    }
    const child = spawn(cmd, args, { windowsHide: true, cwd: opts.cwd });
    let stderr = "";
    let cancelled = false;

    const onAbort = () => {
      cancelled = true;
      try {
        child.kill();
      } catch {
        /* 进程可能已退出 */
      }
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => opts.signal?.removeEventListener("abort", onAbort);

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on("error", (err) => {
      cleanup();
      reject(err);
    });
    child.on("close", (code) => {
      cleanup();
      // 被取消时子进程是被杀掉的，退出码没意义，别当成编码失败
      if (cancelled) reject(new CancelledError("任务已取消，ffmpeg 已终止"));
      else resolve({ code: code ?? -1, stderr });
    });
  });
}

/** 用 ffmpeg 把帧序列编码成 H.264 MP4（可混入音轨） */
export async function encodeFrames(opts: EncodeOptions): Promise<void> {
  const input = path.join(opts.framesDir, `%06d.${opts.ext}`);
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-framerate",
    String(opts.fps),
    "-i",
    input,
  ];

  if (opts.audioPath) {
    args.push("-i", opts.audioPath);
  } else if (opts.silenceSec) {
    args.push(
      "-f",
      "lavfi",
      "-t",
      String(opts.silenceSec),
      "-i",
      "anullsrc=channel_layout=stereo:sample_rate=48000",
    );
  }

  if (opts.bgmPath) {
    args.push("-stream_loop", "-1", "-i", opts.bgmPath);
  }

  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    String(opts.crf ?? 18),
    "-pix_fmt",
    "yuv420p",
    "-vf",
  );

  // 画面滤镜链：先把宽高补成偶数（libx264 要求），再烧字幕
  const filters = ["scale=trunc(iw/2)*2:trunc(ih/2)*2"];
  let ffmpegCwd: string | undefined;
  if (opts.subtitleFile) {
    ffmpegCwd = path.dirname(opts.subtitleFile);
    filters.push(`subtitles=${path.basename(opts.subtitleFile)}`);
  }
  args.push(filters.join(","));
  args.push("-r", String(opts.fps), "-movflags", "+faststart");

  if (opts.audioPath || opts.silenceSec) {
    if (opts.bgmPath) {
      const bgmVol = opts.bgmVolume ?? 0.25;
      const fadeOut = opts.trimSec
        ? `,afade=t=out:st=${Math.max(0, opts.trimSec - 2.5).toFixed(2)}:d=2.5`
        : "";
      args.push(
        "-filter_complex",
        `[1:a]volume=${opts.audioVolume ?? 1}[a1];` +
          `[2:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${bgmVol},` +
          `afade=t=in:st=0:d=1.5${fadeOut}[a2];` +
          `[a1][a2]amix=inputs=2:duration=first:normalize=0[aout]`,
        "-map",
        "0:v:0",
        "-map",
        "[aout]",
      );
    }
    args.push(
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-shortest",
    );
    if (!opts.bgmPath && opts.audioVolume !== undefined && opts.audioVolume !== 1) {
      args.push("-af", `volume=${opts.audioVolume}`);
    }
  }

  // 只有垫乐、没有旁白（纯字卡版）：bgm 是 -stream_loop -1 的无限输入，
  // 不给 -shortest/-t 的话 ffmpeg 会一直补帧，输出无限增长（实测 500MB+ 还停不下来）。
  if (opts.bgmPath && !opts.audioPath && !opts.silenceSec) {
    const bgmVol = opts.bgmVolume ?? 0.25;
    const fadeOut = opts.trimSec
      ? `,afade=t=out:st=${Math.max(0, opts.trimSec - 2.5).toFixed(2)}:d=2.5`
      : "";
    args.push(
      "-map",
      "0:v:0",
      "-filter_complex",
      `[1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=${bgmVol},` +
        `afade=t=in:st=0:d=1.5${fadeOut}[aout]`,
      "-map",
      "[aout]",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-ac",
      "2",
      "-shortest",
    );
  }

  if (opts.trimSec) {
    args.push("-t", String(opts.trimSec));
  }

  args.push(opts.outputPath);

  throwIfAborted(opts.signal);
  const { code, stderr } = await run(resolveFfmpegPath(), args, {
    cwd: ffmpegCwd,
    signal: opts.signal,
  });
  if (code !== 0) {
    const hint = opts.subtitleFile
      ? "\n提示：烧字幕依赖 ffmpeg 的 libass 支持，可用 `ffmpeg -filters | findstr subtitles` 确认。"
      : "";
    throw new Error(`ffmpeg 编码失败（exit ${code}）：${stderr.slice(-2000)}${hint}`);
  }
}

/** 给已完成的视频混入整轨音源（不重编码画面） */
export async function muxAudio(opts: {
  videoPath: string;
  audioPath: string;
  outputPath: string;
  volume?: number;
}): Promise<void> {
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    opts.videoPath,
    "-i",
    opts.audioPath,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-shortest",
    "-movflags",
    "+faststart",
  ];
  if (opts.volume !== undefined && opts.volume !== 1) {
    args.push("-af", `volume=${opts.volume}`);
  }
  args.push(opts.outputPath);

  const { code, stderr } = await run(resolveFfmpegPath(), args);
  if (code !== 0) throw new Error(`混音失败（exit ${code}）：${stderr.slice(-2000)}`);
}

/** 可用的转场类型（ffmpeg xfade 的子集，按"看起来不奇怪"挑的） */
export const TRANSITION_TYPES = [
  "fade",
  "dissolve",
  "fadeblack",
  "fadewhite",
  "slideleft",
  "slideright",
  "slideup",
  "slidedown",
  "wipeleft",
  "circleopen",
  "pixelize",
  "zoomin",
  "hblur",
  "smoothleft",
] as const;

export type TransitionType = (typeof TRANSITION_TYPES)[number];

/**
 * 带转场的分段拼接：视频用 xfade 链式叠加，音频用 acrossfade 同步交叉淡化。
 *
 * 关键点：
 * - 每段先归一到同尺寸/同像素格式/同时间基，否则 xfade 会直接报错；
 * - 总时长 = Σ段长 − (段数−1) × 转场时长，offset 按已合并时长递推；
 * - 有音轨时视频链与音频链都必须建，最后分别 map，否则音画会错位。
 */
export async function concatWithTransition(opts: {
  segments: { path: string; durationSec: number }[];
  outputPath: string;
  transition: TransitionType;
  transitionSec: number;
  hasAudio: boolean;
  fps?: number;
  crf?: number;
  signal?: AbortSignal;
}): Promise<void> {
  const { segments, transition } = opts;
  if (segments.length < 2) {
    throw new Error("转场拼接至少需要 2 段。");
  }

  const shortest = Math.min(...segments.map((s) => s.durationSec));
  const d = Math.min(opts.transitionSec, Math.max(0.1, shortest * 0.8));
  if (d <= 0) throw new Error("转场时长必须大于 0。");

  const inputs: string[] = [];
  for (const seg of segments) inputs.push("-i", seg.path);

  const filters: string[] = [];
  const fps = opts.fps ?? 30;

  // ① 归一化每一段的视频
  segments.forEach((_, i) => {
    filters.push(
      `[${i}:v]settb=AVTB,fps=${fps},format=yuv420p,scale=trunc(iw/2)*2:trunc(ih/2)*2[v${i}]`,
    );
  });

  // ② 链式 xfade：offset 用"已合并时长 − 转场时长"递推
  let mergedDur = segments[0].durationSec;
  let lastV = "[v0]";
  for (let i = 1; i < segments.length; i += 1) {
    const offset = Math.max(0, mergedDur - d);
    const out = i === segments.length - 1 ? "[vout]" : `[vx${i}]`;
    filters.push(
      `${lastV}[v${i}]xfade=transition=${transition}:duration=${d.toFixed(3)}:offset=${offset.toFixed(3)}${out}`,
    );
    lastV = out;
    mergedDur = mergedDur + segments[i].durationSec - d;
  }

  // ③ 音频链：acrossfade 与 xfade 用同样的转场时长，保证音画同步
  let lastA: string | undefined;
  if (opts.hasAudio) {
    segments.forEach((_, i) => {
      filters.push(`[${i}:a]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=N/SR/TB[a${i}]`);
    });
    lastA = "[a0]";
    for (let i = 1; i < segments.length; i += 1) {
      const out = i === segments.length - 1 ? "[aout]" : `[ax${i}]`;
      filters.push(`${lastA}[a${i}]acrossfade=d=${d.toFixed(3)}:c1=tri:c2=tri${out}`);
      lastA = out;
    }
  }

  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    ...inputs,
    "-filter_complex",
    filters.join(";"),
    "-map",
    "[vout]",
  ];
  if (opts.hasAudio) args.push("-map", "[aout]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2");
  args.push(
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    String(opts.crf ?? 18),
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    opts.outputPath,
  );

  const { code, stderr } = await run(resolveFfmpegPath(), args, { signal: opts.signal });
  if (code !== 0) {
    throw new Error(
      `转场拼接失败（transition=${transition}, ${d.toFixed(2)}s，exit ${code}）：${stderr.slice(-1500)}\n` +
        `常见原因：转场时长接近甚至超过最短分段；分段分辨率/帧率不一致。`,
    );
  }
}

/** 分段拼接：优先无损 copy，失败则重编码 */
export async function concatSegments(opts: {
  segments: string[];
  listPath: string;
  outputPath: string;
}): Promise<void> {
  const list = opts.segments
    .map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`)
    .join("\n");
  await fs.writeFile(opts.listPath, `${list}\n`, "utf8");

  const base = ["-y", "-hide_banner", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", opts.listPath];
  const copyArgs = [...base, "-c", "copy", "-movflags", "+faststart", opts.outputPath];
  const copy = await run(resolveFfmpegPath(), copyArgs);
  if (copy.code === 0) return;

  const reencode = await run(resolveFfmpegPath(), [
    ...base,
    "-c:v",
    "libx264",
    "-preset",
    "medium",
    "-crf",
    "18",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    opts.outputPath,
  ]);
  if (reencode.code !== 0) {
    throw new Error(
      `分段拼接失败：copy 报错 ${copy.stderr.slice(-800)}；重编码报错 ${reencode.stderr.slice(-800)}`,
    );
  }
}

/** 从成片里抽一帧（封面 / 关键帧），不经过浏览器，纯 ffmpeg */
export async function extractFrame(opts: {
  videoPath: string;
  atSec: number;
  outPath: string;
  format?: "png" | "jpg";
}): Promise<void> {
  const format = opts.format ?? "png";
  await fs.mkdir(path.dirname(opts.outPath), { recursive: true });
  const args = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-ss",
    String(Math.max(0, opts.atSec)),
    "-i",
    opts.videoPath,
    "-frames:v",
    "1",
    ...(format === "jpg" ? ["-q:v", "2"] : []),
    opts.outPath,
  ];
  const { code, stderr } = await run(resolveFfmpegPath(), args);
  if (code !== 0) {
    throw new Error(
      `抽帧失败（exit ${code}）：${stderr.slice(-800)}\n` +
        `常见原因：视频路径不对、atSec 超过片长、输出目录不可写。`,
    );
  }
}

/**
 * 读音频（或视频）的真实时长，用于「按音频时长定片长」。
 * 只读容器头的 Duration 行，不依赖 ffprobe，也不做整段解码，几十毫秒返回。
 */
export async function probeMediaDuration(filePath: string): Promise<number> {
  const stat = await fs.stat(filePath).catch(() => undefined);
  if (!stat) throw new Error(`音轨文件不存在：${filePath}`);
  if (stat.size === 0) throw new Error(`音轨文件是空文件：${filePath}`);
  const { stderr } = await run(resolveFfmpegPath(), ["-hide_banner", "-i", filePath]);
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (!match) throw new Error(`读不出音轨时长（文件损坏或不支持的格式）：${filePath}`);
  const seconds =
    Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`音轨时长异常（${seconds}s）：${filePath}`);
  }
  return Math.round(seconds * 1000) / 1000;
}

/** 读取生成的视频基本信息，便于回执给调用方 */
export async function probeVideo(filePath: string): Promise<{
  sizeBytes: number;
  durationSec?: number;
}> {
  const stat = await fs.stat(filePath);
  const { code, stderr } = await run(resolveFfmpegPath(), ["-hide_banner", "-i", filePath]);
  if (code === 0) return { sizeBytes: stat.size };
  const match = /Duration:\s*(\d+):(\d+):(\d+\.\d+)/.exec(stderr);
  const durationSec = match
    ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
    : undefined;
  return { sizeBytes: stat.size, durationSec };
}
