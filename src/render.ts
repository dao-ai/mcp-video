import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type CDPSession, type Page } from "playwright-core";
import { resolveBrowserPath, resolveFfmpegPath } from "./env.js";
import { AUDIO_OUT_LABEL, buildAudioGraph } from "./audio.js";
import type { AudioTrackMix } from "./audio.js";
import { complianceDrawtextFilter } from "./compliance.js";

export type FrameFormat = "jpeg" | "png";

/**
 * 截一帧成 JPEG/PNG 的 Buffer。
 *
 * 走 CDP 的 Page.captureScreenshot 而不是 page.screenshot()：后者要经过
 * 「等动画稳定 → 复核视口 → 二次合成」的通用路径，1080×1920 实测 95ms/帧；
 * CDP 直取带 optimizeForSpeed 只要 74ms，画面一致（成片体积差在 0.01 MB 内）。
 * 光标/滚动条已由 FREEZE_STYLE 用 CSS 关掉，不依赖 Playwright 的 caret/animations 选项。
 */
async function shootFrame(
  cdp: CDPSession,
  format: FrameFormat,
  quality: number,
): Promise<Buffer> {
  const result = await cdp.send("Page.captureScreenshot", {
    format,
    ...(format === "jpeg" ? { quality, optimizeForSpeed: true } : {}),
    fromSurface: true,
    captureBeyondViewport: false,
  });
  return Buffer.from(result.data, "base64");
}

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

/**
 * 每帧定位后等几帧 rAF 再截图。
 *
 * `single`（默认）：定位 → 等 1 帧 rAF → 截图。CDP 的 captureScreenshot 本身会强制一次
 * 合成，实测 1 帧已经把样式/WAAPI/React 状态全部落地，和等 2 帧逐帧哈希完全一致
 * （内联 WAAPI 场景与 Next.js 画布页各抽 8 个时间点比对，JPEG 字节级相同），
 * 但每帧少约 16–30 ms —— 900 帧的片就是十几秒。
 *
 * `double`：老行为（等 2 帧）。给那些在 rAF 里再做异步工作、1 帧还停在旧画面的页面留退路。
 */
export type FrameSync = "single" | "double";

export function resolveFrameSync(value: string | undefined): FrameSync {
  return value === "double" ? "double" : "single";
}

/** 把页面时钟定位到 tMs，并按 frameSync 等 1~2 帧再让调用方截图 */
async function seekTo(page: Page, tMs: number, frameSync: FrameSync): Promise<void> {
  const frames = frameSync === "double" ? 2 : 1;
  await page.evaluate(
    async ({ t, frames }) => {
      (window as unknown as { __mcpSeek: (v: number) => void }).__mcpSeek(t);
      for (let i = 0; i < frames; i += 1) {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
    },
    { t: tMs, frames },
  );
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
  /** 等网络安静的上限，超时不算失败（有的页面永远不 idle），默认 3 秒 */
  idleTimeoutMs?: number;
  /** 以下选择器在开拍前隐藏（默认隐藏 Next.js 开发浮标） */
  hideSelectors?: string[];
  /** 起始时间偏移，便于从动画中段开拍 */
  startOffsetSec?: number;
  /** 取消信号：中止后最多再跑完当前帧就退出，浏览器在 finally 里关掉 */
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /**
   * 只采其中一段帧区间 [from, to)（帧号，0 起）。
   * 多进程分片时每个进程抓一段连续帧，各自管道编码成分段，最后无损拼接。
   */
  frameRange?: { from: number; to: number };
  /** 透明底：把页面默认背景改成全透明，帧一律出 PNG（JPEG 没有 alpha），
   * 编码走 VP9 + yuva420p 的 webm，能直接叠在实拍画面上。
   */
  transparent?: boolean;
  /** 每帧定位后等 1 帧还是 2 帧 rAF，默认 single */
  frameSync?: FrameSync;
}

export interface CaptureResult {
  frames: number;
  ext: "jpg" | "png";
}

export interface EncodeOptions {
  framesDir: string;
  ext: "jpg" | "png";
  complianceLabel?: string;
  fps: number;
  outputPath: string;
  crf?: number;
  audioPath?: string;
  audioVolume?: number;
  /** 背景音乐（循环铺满全片，与人声混成单轨） */
  bgmPath?: string;
  /** 附加音轨，按片内绝对秒定位 */
  tracks?: {
    path: string;
    atSec: number;
    volume?: number;
    fadeInSec?: number;
    fadeOutSec?: number;
  }[];
  /** 背景音乐线性增益，默认 0.12（约 -18dB） */
  bgmVolume?: number;
  /** 旁白/整轨淡入秒数，默认 0.3；0 关闭 */
  audioFadeIn?: number;
  /** 尾音淡出秒数，默认 0.5；0 关闭（分段编码时一律给 0） */
  audioFadeOut?: number;
  /** 有旁白时压低 BGM，默认 true */
  bgmDuck?: boolean;
  /** 响度归一化目标 LUFS，默认 -14；false 关闭 */
  loudnorm?: number | false;
  /** 片长（秒），淡出起点按它算。不给就只做淡入 */
  audioDurationSec?: number;
  /** x264 线程数。分片并发时每个 ffmpeg 分少一点，别互相抢核 */
  x264Threads?: number;
  /** 透明底：VP9 + yuva420p 的 webm，音频改 libopus（webm 不收 AAC） */
  transparent?: boolean;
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

export async function launchBrowser(): Promise<Browser> {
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
      ...(process.env.VIDEO_MCP_CONTAINER === "1" ? ["--no-sandbox"] : []),
    ],
  });
}

export async function preparePage(
  browser: Browser,
  opts: Pick<
    CaptureOptions,
    "url" | "width" | "height" | "waitSelector" | "readyTimeoutMs" | "idleTimeoutMs" | "hideSelectors" | "transparent"
  > & {
    /** 页面脚本执行前注入的一段初始化代码（page-audio 用它拦截 AudioContext） */
    initScript?: string;
  },
): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width: opts.width, height: opts.height },
    deviceScaleFactor: 1,
    reducedMotion: "no-preference",
  });

  // 必须在 goto 之前注入：页面的音频代码通常在模块加载/首次渲染时就建好了图，
  // 晚一步注入就只能干看，拦不到 AudioContext。
  if (opts.initScript) {
    await page.addInitScript({ content: opts.initScript });
  }

  const timeout = opts.readyTimeoutMs ?? 45_000;
  // 就绪判定分两段：
  // 1) domcontentloaded 决定「页面到底打开没有」——真打不开要立刻报错；
  // 2) networkidle 只是「等网络安静」，很多页面有轮询/长连接/HMR 永远不会 idle，
  //    原来直接 goto(networkidle) 会卡满 45 s 再抛错、整条渲染失败。
  //    现在给它一个有界窗口（默认 3 s），超时就继续——字体和图片下面还会显式等。
  await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout });
  await page
    .waitForLoadState("networkidle", { timeout: opts.idleTimeoutMs ?? 3_000 })
    .catch(() => undefined);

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

  // 透明底：页面自己的白底用 CSS 压掉；真正的 alpha 还要靠 CDP 把默认背景色设透明，
  // 但那条覆写只对"发命令的那个会话"生效，所以必须在截图会话上发（见 openCaptureSession）。
  if (opts.transparent) {
    await page
      .addStyleTag({ content: "html, body, #__next, main { background: transparent !important; }" })
      .catch(() => undefined);
  }
  return page;
}

/**
 * 截图专用 CDP 会话。透明底时在这个会话上把默认背景色 alpha 设成 0，
 * 不这么做 Page.captureScreenshot 出来的 PNG 仍然是不带 alpha 的 rgb24。
 */
async function openCaptureSession(page: Page, transparent: boolean): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  if (transparent) {
    await cdp
      .send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } })
      .catch(() => undefined);
  }
  return cdp;
}

/** 逐帧定位 + 截图。多页面轮流分摊帧号，同一时刻只被一个页面渲染 */
export async function captureFrames(opts: CaptureOptions): Promise<CaptureResult> {
  const total = Math.max(1, Math.round(opts.durationSec * opts.fps));
  const offsetMs = Math.round((opts.startOffsetSec ?? 0) * 1000);
  const format: FrameFormat = opts.transparent ? "png" : (opts.frameFormat ?? "jpeg");
  const ext = format === "jpeg" ? "jpg" : "png";
  const workerCount = Math.min(Math.max(opts.workers ?? 1, 1), 4, total);
  const frameSync = resolveFrameSync(opts.frameSync);

  await fs.rm(opts.framesDir, { recursive: true, force: true });
  await fs.mkdir(opts.framesDir, { recursive: true });

  const browser = await launchBrowser();
  let done = 0;

  try {
    const sessions = await Promise.all(
      Array.from({ length: workerCount }, async () => {
        const page = await preparePage(browser, opts);
        return { page, cdp: await openCaptureSession(page, Boolean(opts.transparent)) };
      }),
    );

    const worker = async ({ page, cdp }: { page: Page; cdp: CDPSession }, workerIndex: number) => {
      for (let i = workerIndex; i < total; i += workerCount) {
        throwIfAborted(opts.signal);
        const tMs = offsetMs + Math.round((i * 1000) / opts.fps);
        await seekTo(page, tMs, frameSync);

        const buf = await shootFrame(cdp, format, opts.jpegQuality ?? 90);
        await fs.writeFile(
          path.join(opts.framesDir, `${String(i + 1).padStart(6, "0")}.${ext}`),
          buf,
        );

        done += 1;
        opts.onProgress?.(done, total);
      }
    };

    await Promise.all(sessions.map((s, index) => worker(s, index)));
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
    await seekTo(page, Math.round(atSec * 1000), resolveFrameSync(opts.frameSync));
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

/**
 * 组装编码参数。抽出来是为了让"帧落盘后编码"和"边采边编（stdin 管道）"共用同一套
 * 滤镜链、混音逻辑和字幕 cwd，两种模式不会各写一份导致行为漂移。
 * 视频输入永远是第 0 路输入，所以 audio=1 / bgm=2 的索引在两种模式下一致。
 */
function buildEncodeArgs(
  opts: Omit<EncodeOptions, "framesDir" | "ext">,
  videoInput: string[],
): { args: string[]; cwd?: string } {
  const args = ["-y", "-hide_banner", "-loglevel", "error", ...videoInput];
  let nextAudioIndex = 1;

  if (opts.audioPath) {
    args.push("-i", opts.audioPath);
    nextAudioIndex = 2;
  } else if (opts.silenceSec) {
    args.push(
      "-f",
      "lavfi",
      "-t",
      String(opts.silenceSec),
      "-i",
      "anullsrc=channel_layout=stereo:sample_rate=48000",
    );
    nextAudioIndex = 2;
  }

  if (opts.bgmPath) {
    args.push("-stream_loop", "-1", "-i", opts.bgmPath);
    nextAudioIndex = opts.audioPath || opts.silenceSec ? 3 : 2;
  }

  const trackMixes: AudioTrackMix[] = [];
  for (const track of opts.tracks ?? []) {
    args.push("-i", track.path);
    trackMixes.push({
      index: nextAudioIndex,
      atSec: track.atSec,
      volume: track.volume,
      fadeInSec: track.fadeInSec,
      fadeOutSec: track.fadeOutSec,
    });
    nextAudioIndex += 1;
  }

  if (opts.transparent) {
    // 透明底：VP9 + yuva420p 装进 webm，浏览器/剪映都能保留 alpha。
    // -auto-alt-ref 0 是 VP9 alpha 的硬要求，开了 alt-ref 会把 alpha 平面吃掉。
    args.push(
      "-c:v",
      "libvpx-vp9",
      "-pix_fmt",
      "yuva420p",
      "-b:v",
      "0",
      "-crf",
      String(opts.crf ?? 28),
      "-auto-alt-ref",
      "0",
      "-row-mt",
      "1",
      "-vf",
    );
  } else {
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
  }

  // 画面滤镜链：先把宽高补成偶数（libx264/VP9 都要求），再烧字幕
  const filters = ["scale=trunc(iw/2)*2:trunc(ih/2)*2"];
  let cwd: string | undefined;
  if (opts.subtitleFile) {
    cwd = path.dirname(opts.subtitleFile);
    filters.push(`subtitles=${path.basename(opts.subtitleFile)}`);
  }
  if (opts.complianceLabel) {
    const watermark = complianceDrawtextFilter(opts.complianceLabel);
    if (watermark) filters.push(watermark);
  }
  args.push(filters.join(","), "-r", String(opts.fps));
  // faststart 是 mp4 的东西，写进 webm 会直接报错
  if (!opts.transparent) args.push("-movflags", "+faststart");

  if (opts.x264Threads !== undefined) {
    args.push("-threads", String(Math.max(1, Math.round(opts.x264Threads))));
  }

  // 音频链：旁白（或等长静音）+ 可选 BGM，统一交给 buildAudioGraph 拼，
  // 淡入淡出、ducking、响度归一化都在那里一次算好。视频恒为 0 路。
  const hasVoice = Boolean(opts.audioPath ?? opts.silenceSec);
  const hasBgm = Boolean(opts.bgmPath);
  const audioGraph = buildAudioGraph({
    voice: hasVoice,
    bgm: hasBgm,
    tracks: trackMixes,
    voiceVolume: opts.audioVolume,
    bgmVolume: opts.bgmVolume,
    fadeInSec: opts.audioFadeIn,
    fadeOutSec: opts.audioFadeOut,
    duckBgm: opts.bgmDuck,
    loudnormLufs: opts.loudnorm,
    durationSec: opts.audioDurationSec ?? opts.trimSec,
  });
  if (audioGraph) {
    args.push(
      "-map",
      "0:v:0",
      "-filter_complex",
      audioGraph,
      "-map",
      `[${AUDIO_OUT_LABEL}]`,
      "-c:a",
      opts.transparent ? "libopus" : "aac",
      "-b:a",
      opts.transparent ? "128k" : "192k",
      "-ar",
      "48000",
      "-ac",
      "2",
      // BGM 是 -stream_loop -1 的无限输入，没有 -shortest 会一直补帧，输出无限增长
      "-shortest",
    );
  }

  if (opts.trimSec) {
    args.push("-t", String(opts.trimSec));
  }

  args.push(opts.outputPath);
  return { args, cwd };
}

/** 用 ffmpeg 把帧序列编码成 H.264 MP4（可混入音轨） */
export async function encodeFrames(opts: EncodeOptions): Promise<void> {
  const input = path.join(opts.framesDir, `%06d.${opts.ext}`);
  const { args, cwd } = buildEncodeArgs(opts, [
    "-framerate",
    String(opts.fps),
    "-i",
    input,
  ]);

  throwIfAborted(opts.signal);
  const { code, stderr } = await run(resolveFfmpegPath(), args, {
    cwd,
    signal: opts.signal,
  });
  if (code !== 0) {
    const hint = opts.subtitleFile
      ? "\n提示：烧字幕依赖 ffmpeg 的 libass 支持，可用 `ffmpeg -filters | findstr subtitles` 确认。"
      : "";
    throw new Error(`ffmpeg 编码失败（exit ${code}）：${stderr.slice(-2000)}${hint}`);
  }
}

export type PipelinedEncodeOptions = CaptureOptions &
  Omit<EncodeOptions, "framesDir" | "ext"> & { framesDir?: string };

/**
 * 边采边编：截一帧就把 JPEG 直接丢进 ffmpeg 的 stdin，编码和采集同时进行。
 * 相比"全部采完再编码"，省掉的是纯空等时间（本机 6 秒片约省 40%，30 秒片约省 35%），
 * 并且不再往磁盘写几百 MB 中间帧。
 *
 * 限制（有意为之，不硬凑）：
 * - 帧必须按顺序进管道，所以只有单页面采集（workers=1）走这条路；要多页并行仍走两段式；
 * - 传了 keepFrames 时不走这条路：这条路根本不落盘，留不下可复查的帧。
 */
export async function captureAndEncode(opts: PipelinedEncodeOptions): Promise<CaptureResult> {
  const total = Math.max(1, Math.round(opts.durationSec * opts.fps));
  // 分片：只采 [first, last) 这段帧，管道里喂的也就是这段，出的分段时长自然等于它
  const first = Math.max(0, Math.min(total, Math.round(opts.frameRange?.from ?? 0)));
  const last = Math.max(first, Math.min(total, Math.round(opts.frameRange?.to ?? total)));
  const count = Math.max(1, last - first);
  const offsetMs = Math.round((opts.startOffsetSec ?? 0) * 1000);
  const format: FrameFormat = opts.transparent ? "png" : (opts.frameFormat ?? "jpeg");
  const quality = opts.jpegQuality ?? 90;
  const ext = format === "jpeg" ? "jpg" : "png";
  const frameSync = resolveFrameSync(opts.frameSync);

  const { args, cwd } = buildEncodeArgs(opts, [
    "-f",
    "image2pipe",
    "-vcodec",
    format === "jpeg" ? "mjpeg" : "png",
    "-framerate",
    String(opts.fps),
    "-i",
    "-",
  ]);

  throwIfAborted(opts.signal);

  const child = spawn(resolveFfmpegPath(), args, {
    cwd,
    windowsHide: true,
    stdio: ["pipe", "ignore", "pipe"],
  });

  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString();
    if (stderr.length > 40000) stderr = stderr.slice(-20000);
  });

  let exitCode: number | undefined;
  const closed = new Promise<number>((resolve) => {
    child.on("close", (code) => {
      exitCode = code ?? -1;
      resolve(exitCode);
    });
    child.on("error", (err) => {
      stderr += String(err);
      exitCode = -1;
      resolve(-1);
    });
  });
  const killChild = () => {
    if (exitCode === undefined) child.kill();
  };
  // ffmpeg 被 kill 后继续写 stdin 会抛 EPIPE；不接住这个 error 事件会直接把进程带崩
  child.stdin.on("error", () => undefined);
  opts.signal?.addEventListener("abort", killChild);

  const browser = await launchBrowser();
  let done = 0;
  try {
    const page = await preparePage(browser, opts);
    const cdp = await openCaptureSession(page, Boolean(opts.transparent));
    for (let i = first; i < last; i += 1) {
      throwIfAborted(opts.signal);
      // ffmpeg 提前挂了（参数不对、滤镜不存在）就别再白采
      if (exitCode !== undefined) break;

      const tMs = offsetMs + Math.round((i * 1000) / opts.fps);
      await seekTo(page, tMs, frameSync);

      const buf = await shootFrame(cdp, format, quality);

      // 背压：ffmpeg 读得慢时 write 会返回 false，等它消化完再继续截，防止内存堆积。
      // 同时和 closed 赛跑：ffmpeg 中途挂掉时 drain 永远不会来，不能无限等。
      if (!child.stdin.write(buf)) {
        await Promise.race([
          new Promise<void>((resolve) => child.stdin.once("drain", () => resolve())),
          closed.then(() => undefined),
        ]);
      }
      done += 1;
      opts.onProgress?.(done, count);
    }
  } catch (err) {
    killChild();
    throw err;
  } finally {
    await browser.close().catch(() => undefined);
    opts.signal?.removeEventListener("abort", killChild);
  }

  child.stdin.end();
  const code = await closed;
  if (code !== 0) {
    if (opts.signal?.aborted) throw new CancelledError();
    const hint = opts.subtitleFile
      ? "\n提示：烧字幕依赖 ffmpeg 的 libass 支持，可用 `ffmpeg -filters | findstr subtitles` 确认。"
      : "";
    throw new Error(`ffmpeg 编码失败（exit ${code}）：${stderr.slice(-2000)}${hint}`);
  }
  return { frames: done, ext };
}

export const SIZE_PRESETS = {
  vertical: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 },
  landscape: { width: 1920, height: 1080 },
  portrait: { width: 1080, height: 1350 },
} as const;

export type SizePreset = keyof typeof SIZE_PRESETS;

export const TRANSPARENT_FORMATS = ["webm", "hevc"] as const;
export type TransparentFormat = (typeof TRANSPARENT_FORMATS)[number];

export function resolveTransparentFormat(
  format: TransparentFormat | undefined,
): TransparentFormat {
  return format ?? "webm";
}

/** 预设 / 自定义宽高 → 实际视口。自定义宽高优先级最高 */
export function resolveViewport(
  preset: SizePreset | undefined,
  width: number | undefined,
  height: number | undefined,
): { width: number; height: number } {
  if (width && height) return { width, height };
  const base = SIZE_PRESETS[preset ?? "vertical"];
  return { width: width ?? base.width, height: height ?? base.height };
}

/**
 * 多比例一次出：给了 presets 就逐份返回（tag 用于文件名后缀），
 * 否则退回单份（自定义 width/height 优先，没有就用 size 预设）。
 */
export function planSizeTargets(
  presets: SizePreset[] | undefined,
  size: SizePreset | undefined,
  width: number | undefined,
  height: number | undefined,
): { width: number; height: number; tag?: string }[] {
  if (presets && presets.length > 0) {
    return presets.map((p) => ({ ...SIZE_PRESETS[p], tag: p }));
  }
  return [{ ...resolveViewport(size, width, height), tag: undefined }];
}

/**
 * 把 total 帧切成 n 段连续区间（帧号 [from,to)）。
 * 多进程分片时每段各起一个浏览器 + 一个 ffmpeg 管道，最后无损拼接：
 * 实测 1080×1920 15 秒片 46.2s → 34.8s（-25%），20 秒片 58.2s → 46.4s（-20%）；
 * 再往上加进程只会互相抢核（4 片反而退到 -10%），所以上限锁 4。
 */
export function planShards(total: number, shards: number): { from: number; to: number }[] {
  const n = Math.min(Math.max(1, Math.round(shards)), 4, Math.max(1, total));
  if (n === 1) return [{ from: 0, to: total }];
  const per = Math.ceil(total / n);
  const out: { from: number; to: number }[] = [];
  for (let i = 0; i < n; i += 1) {
    const from = i * per;
    const to = Math.min(total, from + per);
    if (from < to) out.push({ from, to });
  }
  return out;
}

/**
 * 自动分片：不给 `shards` 时按机器和片长自己挑一个不容易翻车的片数。
 *
 * 本机实测（i5-8350U，4 物理核 / 8 逻辑核，1080×1920 / 30 fps / 边采边编）：
 * | 片长 | 1 片 | 2 片 | 3 片 |
 * | 8 s  | 29.3 s | 24.6 s（−16%） | 28.4 s |
 * | 15 s | 56.2 s | 42.7 s（−24%） | 47.5 s |
 * 结论：这台机器 2 片是甜点，3 片开始被物理核和内存拖住（自由内存只剩 2.4 GB）。
 * 所以自动策略保守取 2 片，只有逻辑核 ≥ 12（通常物理 ≥ 6）且片长 ≥ 30 s 才上 3 片；
 * 分片会翻倍吃内存（每片一个浏览器 + 一个 ffmpeg），内存紧张时干脆单进程。
 */
export function planAutoShards(o: {
  totalFrames: number;
  /** os.cpus().length（Windows 上是逻辑核） */
  logicalCpus: number;
  /** os.freemem() 的字节数 */
  freeMemBytes: number;
  transparent?: boolean;
  /** 只有边采边编（单页面、不留帧）才能分片 */
  pipeline?: boolean;
}): number {
  if (o.transparent) return 1; // alpha 链不能分段拼接
  if (!o.pipeline) return 1; // 多页面并行时不叠分片
  if (o.logicalCpus < 4) return 1;
  if (o.totalFrames < 240) return 1; // 8 秒以下，浏览器启动开销吃掉了收益
  if (o.freeMemBytes < 1.5 * 1024 ** 3) return 1;
  if (o.logicalCpus >= 12 && o.totalFrames >= 900) return 3;
  return 2;
}

/** 给已完成的视频混入整轨音源（不重编码画面） */
export async function muxAudio(opts: {  videoPath: string;
  audioPath?: string;
  bgmPath?: string;
  tracks?: {
    path: string;
    atSec: number;
    volume?: number;
    fadeInSec?: number;
    fadeOutSec?: number;
  }[];
  bgmVolume?: number;
  duckBgm?: boolean;
  outputPath: string;
  volume?: number;
  fadeInSec?: number;
  fadeOutSec?: number;
  durationSec?: number;
  loudnormLufs?: number | false;
  /** 目标是 webm（透明底片）时音频要用 libopus */
  transparent?: boolean;
}): Promise<void> {
  const hasVoice = Boolean(opts.audioPath);
  const hasBgm = Boolean(opts.bgmPath);
  const hasTracks = (opts.tracks?.length ?? 0) > 0;
  if (!hasVoice && !hasBgm && !hasTracks) {
    throw new Error("muxAudio 需要 audioPath、bgmPath 或 tracks 至少一个");
  }

  const args = ["-y", "-hide_banner", "-loglevel", "error", "-i", opts.videoPath];
  if (hasVoice) args.push("-i", opts.audioPath as string);
  // BGM 循环铺满：分片模式的成片时长只在这里才和音频合流
  if (hasBgm) args.push("-stream_loop", "-1", "-i", opts.bgmPath as string);

  let nextAudioIndex = 1;
  if (hasVoice) nextAudioIndex += 1;
  if (hasBgm) nextAudioIndex += 1;
  const trackMixes: AudioTrackMix[] = [];
  for (const track of opts.tracks ?? []) {
    args.push("-i", track.path);
    trackMixes.push({
      index: nextAudioIndex,
      atSec: track.atSec,
      volume: track.volume,
      fadeInSec: track.fadeInSec,
      fadeOutSec: track.fadeOutSec,
    });
    nextAudioIndex += 1;
  }

  const graph = buildAudioGraph({
    voice: hasVoice,
    bgm: hasBgm,
    tracks: trackMixes,
    voiceVolume: opts.volume,
    bgmVolume: opts.bgmVolume,
    duckBgm: opts.duckBgm,
    fadeInSec: opts.fadeInSec,
    fadeOutSec: opts.fadeOutSec,
    durationSec: opts.durationSec,
    loudnormLufs: opts.loudnormLufs,
  });
  args.push("-map", "0:v:0", "-c:v", "copy");
  args.push("-filter_complex", graph as string, "-map", `[${AUDIO_OUT_LABEL}]`);
  args.push(
    "-c:a",
    opts.transparent ? "libopus" : "aac",
    "-b:a",
    opts.transparent ? "128k" : "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
  );
  if (!opts.transparent) args.push("-movflags", "+faststart");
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


