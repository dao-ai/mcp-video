#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import {
  captureFrames,
  captureAndEncode,
  captureStill,
  concatSegments,
  concatWithTransition,
  encodeFrames,
  extractFrame,
  isCancelled,
  CancelledError,
  muxAudio,
  planShards,
  planSizeTargets,
  resolveViewport,
  SIZE_PRESETS,
  probePageDuration,
  probeMediaDuration,
  probeVideo,
  TRANSITION_TYPES,
  type CaptureOptions,
  type SizePreset,
} from "./render.js";
import { prepareSubtitleFile, subtitleFileName } from "./subtitles.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { cleanOutputs, formatCleanResult, resolveCleanConfig } from "./cleanup.js";
import { resolveBaseUrl, resolveOutputDir, resolveWorkDir, slugify } from "./env.js";

// 版本号只留一份：从 package.json 读，避免常量与发包版本不同步。
// dist/index.js 在 dist/ 下，../package.json 就是包根，发布后同样成立。
const pkg = createRequire(import.meta.url)("../package.json") as { version: string };
const VERSION = pkg.version;

interface ResolvedTarget {
  url: string;
  cleanup?: () => Promise<void>;
}

/** 把「Next.js 路由 / 绝对 URL / 内联 HTML」统一解析成可访问的地址 */
async function resolveTarget(args: { page?: string; html?: string }): Promise<ResolvedTarget> {
  if (args.html && args.page) {
    throw new Error("page 和 html 只能二选一。");
  }
  if (args.html) {
    const workDir = resolveWorkDir();
    const file = path.join(workDir, `inline-${Date.now()}.html`);
    await fs.writeFile(file, args.html, "utf8");
    return {
      url: pathToFileURL(file).href,
      cleanup: () => fs.rm(file, { force: true }),
    };
  }
  if (!args.page) {
    throw new Error("必须提供 page（例如 /render/demo）或 html。");
  }
  if (/^https?:\/\//i.test(args.page) || args.page.startsWith("file:")) {
    return { url: args.page };
  }
  const base = resolveBaseUrl();
  return { url: `${base}${args.page.startsWith("/") ? args.page : `/${args.page}`}` };
}

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function fileUri(p: string): string {
  // pathToFileURL 会正确编码空格、中文与 Windows 盘符；
  // 手写 `file:///` + 反斜杠替换在含空格/中文的路径上会生成客户端打不开的 URI。
  return pathToFileURL(p).href;
}

/** 工具内部错误统一出口：不抛异常，返回 isError 结果，文案由工具自己组织 */
function toolError(message: string): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  return { content: [{ type: "text", text: message }], isError: true };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* ------------------------------ 渲染任务队列 ------------------------------ */

type JobStatus = "queued" | "running" | "done" | "cancelled" | "error";

interface RenderJob {
  id: string;
  status: JobStatus;
  url: string;
  outputPath: string;
  /** 多比例一次出时的全部成片（顺序与 sizes 一致）；单份时留空 */
  outputPaths?: string[];
  createdAt: number;
  progress: { done: number; total: number };
  frames?: number;
  sizeBytes?: number;
  elapsedSec?: number;
  error?: string;
  audioPath?: string;
  /** 取消失控开关：只对内存里的任务有效 */
  controller?: AbortController;
  done: Promise<void>;
}

const jobs = new Map<string, RenderJob>();
const JOB_KEEP = 50;

/* 并发上限：逐帧截图与编码都是整机 CPU，同时跑两个只会互相拖慢。
   默认 1，可用 VIDEO_MCP_MAX_CONCURRENCY 调大。 */
const MAX_CONCURRENT = Math.max(
  1,
  Math.round(Number(process.env.VIDEO_MCP_MAX_CONCURRENCY ?? 1)) || 1,
);
let activeSlots = 0;
const slotWaiters: { resolve: () => void; reject: (err: Error) => void; signal?: AbortSignal }[] = [];

function queuedCount(): number {
  return slotWaiters.length;
}

function acquireSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CancelledError());
  if (activeSlots < MAX_CONCURRENT) {
    activeSlots += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const waiter = { resolve, reject, signal };
    slotWaiters.push(waiter);
    signal?.addEventListener(
      "abort",
      () => {
        const i = slotWaiters.indexOf(waiter);
        if (i >= 0) {
          slotWaiters.splice(i, 1);
          reject(new CancelledError());
        }
      },
      { once: true },
    );
  });
}

/** 让出名额：有排队者就直接把名额转给它，activeSlots 不变 */
function releaseSlot(): void {
  const next = slotWaiters.shift();
  if (next) next.resolve();
  else activeSlots = Math.max(0, activeSlots - 1);
}

function rememberJob(job: RenderJob) {
  jobs.set(job.id, job);
  if (jobs.size > JOB_KEEP) {
    const oldest = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (oldest) jobs.delete(oldest.id);
  }
  void persistJob(job);
}

function jobSummary(job: RenderJob): string {
  const head = {
    queued: "🕒 排队中",
    running: "⏳ 渲染中",
    done: "🎬 已完成",
    cancelled: "🚫 已取消",
    error: "❌ 失败",
  }[job.status];
  const lines = [
    `${head}：${path.basename(job.outputPath)}（任务 ${job.id}）`,
    `来源 ${job.url}`,
  ];
  if (job.status === "queued") {
    lines.push(`前面还有 ${queuedCount()} 个任务在排队（并发上限 ${MAX_CONCURRENT}）`);
  }
  if (job.status === "running") {
    lines.push(`进度 ${job.progress.done}/${job.progress.total} 帧`);
  }
  if (job.status === "done") {
    lines.push(`${job.frames} 帧 · ${job.elapsedSec}s 渲染 · ${formatMB(job.sizeBytes ?? 0)}`);
    if (job.outputPaths && job.outputPaths.length > 1) {
      lines.push(...job.outputPaths);
    } else {
      lines.push(job.outputPath);
    }
  }
  if (job.status === "cancelled") lines.push(job.error ?? "已按请求取消，中间产物已清理。");
  if (job.status === "error") lines.push(job.error ?? "未知错误");
  return lines.join("\n");
}

/* ------------------------------ 分片并行出片 ------------------------------ */
/* 单进程采集时，采集占单帧耗时的 60%+，开几个进程分着采是唯一能真正压时间的办法。
   每段各起一个浏览器 + 一个 ffmpeg 管道（帧直接进 stdin），出好分段后无损拼接，
   最后才把音轨混进来 —— 音频不参与分片，避免各段 AAC 边界对不齐。 */

async function renderSharded(o: {
  plan: { from: number; to: number }[];
  capture: CaptureOptions;
  outputPath: string;
  shardDir: string;
  crf?: number;
  durationSec: number;
  subtitle?: { text?: string; filePath?: string; font?: string; outDir: string; width: number; height: number };
  audio: {
    audioPath?: string;
    audioVolume?: number;
    bgmPath?: string;
    bgmVolume?: number;
    bgmDuck?: boolean;
    fadeIn?: number;
    fadeOut?: number;
    loudnorm?: number | false;
  };
  transparent?: boolean;
  signal?: AbortSignal;
}): Promise<{ frames: number; ext: "jpg" | "png" }> {
  await fs.rm(o.shardDir, { recursive: true, force: true });
  await fs.mkdir(o.shardDir, { recursive: true });

  const total = o.plan.reduce((sum, b) => sum + (b.to - b.from), 0);
  const cores = os.cpus().length || 2;
  const threads = Math.max(1, Math.floor(cores / o.plan.length));
  const counts = new Array<number>(o.plan.length).fill(0);
  const segments: string[] = new Array<string>(o.plan.length);

  await Promise.all(
    o.plan.map(async (b, i) => {
      const segPath = path.join(o.shardDir, `seg-${i + 1}.mp4`);
      // 字幕按分片的绝对时间窗切片，第 i 段的时间轴从 from/fps 开始
      let segSubtitle: string | undefined;
      if (o.subtitle && (o.subtitle.text || o.subtitle.filePath)) {
        segSubtitle = await prepareSubtitleFile({
          text: o.subtitle.text,
          filePath: o.subtitle.filePath,
          font: o.subtitle.font,
          width: o.subtitle.width,
          height: o.subtitle.height,
          outDir: o.subtitle.outDir,
          fileName: subtitleFileName(`subs-${i + 1}`),
          window: { startSec: b.from / o.capture.fps, durationSec: (b.to - b.from) / o.capture.fps },
        });
      }

      await captureAndEncode({
        ...o.capture,
        frameRange: b,
        outputPath: segPath,
        crf: o.crf,
        x264Threads: threads,
        subtitleFile: segSubtitle,
        onProgress: (done) => {
          counts[i] = done;
          o.capture.onProgress?.(
            counts.reduce((sum, n) => sum + n, 0),
            total,
          );
        },
      });
      segments[i] = segPath;
    }),
  );

  const concatPath = path.join(o.shardDir, "concat.mp4");
  await concatSegments({
    segments,
    listPath: path.join(o.shardDir, "list.txt"),
    outputPath: concatPath,
  });

  const { audioPath, bgmPath } = o.audio;
  if (audioPath || bgmPath) {
    await muxAudio({
      videoPath: concatPath,
      audioPath,
      bgmPath,
      bgmVolume: o.audio.bgmVolume,
      duckBgm: o.audio.bgmDuck,
      outputPath: o.outputPath,
      volume: o.audio.audioVolume,
      fadeInSec: o.audio.fadeIn,
      fadeOutSec: o.audio.fadeOut,
      durationSec: o.durationSec,
      loudnormLufs: o.audio.loudnorm,
      transparent: o.transparent,
    });
  } else {
    await fs.rename(concatPath, o.outputPath).catch(async () => {
      await fs.copyFile(concatPath, o.outputPath);
      await fs.rm(concatPath, { force: true });
    });
  }

  return { frames: total, ext: o.capture.frameFormat === "png" ? "png" : "jpg" };
}

/* ------------------------------ 任务落盘 ------------------------------ */
/* 任务表只在内存里的话，进程重启 / 客户端重连后 get_render 就查不到成片了。
   每个任务落一份 JSON 到 workDir/jobs/<id>.json，内存未命中时回读。

   注意：这里用 function 声明（会被提升），所以上面的 rememberJob 可以直接调用。 */

function jobsDir(): string {
  return path.join(resolveWorkDir(), "jobs");
}

async function persistJob(job: RenderJob): Promise<void> {
  const payload = {
    id: job.id,
    status: job.status,
    url: job.url,
    outputPath: job.outputPath,
    createdAt: job.createdAt,
    progress: job.progress,
    frames: job.frames,
    sizeBytes: job.sizeBytes,
    elapsedSec: job.elapsedSec,
    error: job.error,
    audioPath: job.audioPath,
    finishedAt: job.status === "running" ? undefined : Date.now(),
  };
  try {
    await fs.mkdir(jobsDir(), { recursive: true });
    await fs.writeFile(
      path.join(jobsDir(), `${job.id}.json`),
      JSON.stringify(payload, null, 2),
      "utf8",
    );
  } catch {
    /* 落盘失败不该影响出片，静默放过 */
  }
}

/** 从磁盘恢复一个任务；进程重启后遗留的 running 按产物是否落盘判定成败 */
async function loadJobFromDisk(id: string): Promise<RenderJob | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(jobsDir(), `${id}.json`), "utf8");
  } catch {
    return undefined;
  }
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (typeof data?.id !== "string" || data.id !== id) return undefined;

  const job: RenderJob = {
    id,
    status: (data.status as JobStatus) ?? "error",
    url: typeof data.url === "string" ? data.url : "",
    outputPath: typeof data.outputPath === "string" ? data.outputPath : "",
    createdAt: typeof data.createdAt === "number" ? data.createdAt : Date.now(),
    progress: (data.progress as { done: number; total: number }) ?? { done: 0, total: 0 },
    frames: typeof data.frames === "number" ? data.frames : undefined,
    sizeBytes: typeof data.sizeBytes === "number" ? data.sizeBytes : undefined,
    elapsedSec: typeof data.elapsedSec === "number" ? data.elapsedSec : undefined,
    error: typeof data.error === "string" ? data.error : undefined,
    audioPath: typeof data.audioPath === "string" ? data.audioPath : undefined,
    done: Promise.resolve(),
  };

  // 进程重启后遗留的"排队中/渲染中"都算中断：看产物在不在决定成败
  if (job.status === "running" || job.status === "queued") {
    const finished =
      job.outputPath !== "" &&
      (await fs.stat(job.outputPath).then((s) => s.size > 0).catch(() => false));
    if (finished) {
      job.status = "done";
      job.error = undefined;
    } else {
      job.status = "error";
      job.error = "任务在渲染途中随服务进程一起中断了，需要重新出片。";
    }
    void persistJob(job);
  }
  return job;
}

/** 启动时清理过期的任务记录，避免任务目录无限堆积 */
async function pruneJobRecords(maxAgeDays = 14): Promise<void> {
  const cutoff = Date.now() - maxAgeDays * 24 * 3600 * 1000;
  try {
    const entries = await fs.readdir(jobsDir());
    await Promise.all(
      entries
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => {
          const full = path.join(jobsDir(), name);
          const stat = await fs.stat(full).catch(() => undefined);
          if (stat && stat.mtimeMs < cutoff) await fs.rm(full, { force: true }).catch(() => undefined);
        }),
    );
  } catch {
    /* 目录还不存在，忽略 */
  }
}

/* ------------------------------ 命令行入口 ------------------------------ */
/* 计划任务/脚本没有 MCP 客户端，需要一条一次性的出片命令：
   node dist/index.js render --page /render/demo --duration 8 --name demo */

interface CliArgs {
  [key: string]: string | boolean;
}

function parseCliArgs(argv: string[]): CliArgs {
  const out: CliArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

async function runCli(command: "render" | "still" | "poster", argv: string[]): Promise<number> {
  const flags = parseCliArgs(argv);
  const asString = (k: string) => (typeof flags[k] === "string" ? flags[k] : undefined);
  const asNumber = (k: string) => {
    const v = asString(k);
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  // poster 不需要 --page：从已有成片里抽帧
  if (command === "poster") {
    const video = asString("video") ?? (await latestVideo());
    if (!video) {
      console.error(`❌ 找不到视频：用 --video 指定成片路径（输出目录 ${resolveOutputDir()} 里也没有 mp4）`);
      return 2;
    }
    const format = asString("format") === "jpg" ? "jpg" : "png";
    const at = asNumber("at") ?? 1;
    const outDir = asString("out-dir");
    const outputDir = outDir ? path.resolve(outDir) : resolveOutputDir();
    const outPath = path.join(
      outputDir,
      `${slugify(asString("name") ?? "cover")}-${String(at).replace(/\./g, "p")}s-${Date.now()}.${format}`,
    );
    await extractFrame({ videoPath: video, atSec: at, outPath, format });
    console.log(JSON.stringify({ ok: true, output: outPath, video, atSec: at, format }, null, 2));
    return 0;
  }

  const page = asString("page") ?? asString("url");
  if (!page) {
    console.error("❌ 缺少 --page（Next.js 路由如 /render/demo，或完整 URL）");
    return 2;
  }

  const size = (asString("size") ?? "vertical") as SizePreset;
  if (!(size in SIZE_PRESETS)) {
    console.error(`❌ 未知尺寸预设 ${size}，可选 ${Object.keys(SIZE_PRESETS).join(" / ")}`);
    return 2;
  }
  const { width, height } = resolveViewport(size, asNumber("width"), asNumber("height"));
  const fps = Math.round(asNumber("fps") ?? 30);
  const name = asString("name") ?? "video";
  const waitSelector = asString("wait-selector");
  const outDir = asString("out-dir");
  const outputDir = outDir ? path.resolve(outDir) : resolveOutputDir();
  await fs.mkdir(outputDir, { recursive: true });

  const base = resolveBaseUrl();
  const url = /^https?:\/\//i.test(page) || page.startsWith("file:")
    ? page
    : `${base}${page.startsWith("/") ? page : `/${page}`}`;

  if (command === "still") {
    const target = path.join(outputDir, `${slugify(name)}-${Date.now()}.png`);
    await captureStill(
      { url, width, height, outPath: target, waitSelector, hideSelectors: [".nextjs-badge"] },
      asNumber("at") ?? 0,
    );
    console.log(JSON.stringify({ ok: true, output: target, width, height }, null, 2));
    return 0;
  }

  const durationFlag = asString("duration");
  const audioArg = asString("audio");
  let durationSec: number;
  if (durationFlag === "auto") {
    const probed = await probePageDuration({ url, width, height, waitSelector });
    if (!probed) {
      console.error("❌ --duration auto 失败：页面没有声明 window.__meta.durationSec");
      return 3;
    }
    durationSec = probed;
  } else if (durationFlag === "audio" || (!durationFlag && audioArg)) {
    // 配音片：片长直接等于音轨真实时长，省得手抄一个对不齐的数字
    if (!audioArg) {
      console.error("❌ --duration audio 需要同时给 --audio <音轨路径>");
      return 2;
    }
    try {
      durationSec = await probeMediaDuration(audioArg);
    } catch (err) {
      console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
      return 3;
    }
  } else {
    durationSec = Number(durationFlag ?? "6");
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      console.error(`❌ --duration 取值不合法：${durationFlag}`);
      return 2;
    }
  }

  const stamp = Date.now();
  const transparent = Boolean(flags["transparent"]);
  const sizesArg = asString("sizes");
  const cliSizes = planSizeTargets(
    sizesArg
      ? sizesArg
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean) as SizePreset[]
      : undefined,
    size,
    width,
    height,
  );
  const ext = transparent ? "webm" : "mp4";
  const outputPaths = cliSizes.map((s) =>
    path.join(outputDir, `${slugify(name)}${s.tag ? `-${s.tag}` : ""}-${stamp}.${ext}`),
  );
  const framesDir = path.join(resolveWorkDir(), `cli-${stamp}`);
  const subtitleDir = path.join(resolveWorkDir(), `subs-cli-${stamp}`);
  const shardDir = path.join(resolveWorkDir(), `shard-cli-${stamp}`);
  const startedAt = Date.now();

  const subtitlesArg = asString("subtitles");

  // 每片至少 60 帧才值回浏览器启动开销；透明底走 alpha 链，不分片
  const shardCount = transparent
    ? 1
    : Math.min(
        Math.round(asNumber("shards") ?? 1),
        Math.max(1, Math.floor(Math.round(durationSec * fps) / 60)),
      );

  const cliAudio: Parameters<typeof renderSharded>[0]["audio"] = {
    audioPath: asString("audio"),
    audioVolume: asNumber("volume"),
    bgmPath: asString("bgm"),
    bgmVolume: asNumber("bgm-volume"),
    bgmDuck: flags["no-duck"] ? false : undefined,
    fadeIn: asNumber("audio-fade-in"),
    fadeOut: asNumber("audio-fade-out"),
    loudnorm: flags["no-loudnorm"] ? false : asNumber("loudnorm"),
  };
  const cliProgress = (done: number, total: number) => {
    if (done % Math.max(1, Math.round(total / 10)) !== 0 && done !== total) return;
    console.error(`  采集 ${done}/${total} 帧`);
  };

  try {
    let framesTotalOut = 0;
    const outputs: { output: string; width: number; height: number; frames: number; sizeBytes: number }[] = [];

    for (let si = 0; si < cliSizes.length; si += 1) {
      const { width: w, height: h, tag } = cliSizes[si];
      const outPath = outputPaths[si];
      const suffix = tag ? `-${tag}` : "";
      const framesDirForSize = `${framesDir}${suffix}`;
      const sizeSubtitle = subtitlesArg
        ? await prepareSubtitleFile({
            filePath: subtitlesArg,
            font: asString("subtitle-font"),
            width: w,
            height: h,
            outDir: subtitleDir,
            fileName: subtitleFileName(`subs${suffix}`),
          })
        : undefined;

      let result: { frames: number; ext: "jpg" | "png" };
      if (shardCount > 1 && !flags["keep-frames"]) {
        // 分片并行：每片一个浏览器 + 一个 ffmpeg 管道，最后无损拼接再混音
        result = await renderSharded({
          plan: planShards(Math.round(durationSec * fps), shardCount),
          capture: {
            url,
            width: w,
            height: h,
            durationSec,
            fps,
            framesDir: framesDirForSize,
            waitSelector,
            workers: 1,
            transparent,
            onProgress: cliProgress,
          },
          outputPath: outPath,
          shardDir: `${shardDir}${suffix}`,
          crf: asNumber("crf"),
          durationSec,
          subtitle: subtitlesArg
            ? { filePath: subtitlesArg, font: asString("subtitle-font"), outDir: subtitleDir, width: w, height: h }
            : undefined,
          audio: cliAudio,
        });
      } else {
        result = await captureFrames({
          url,
          width: w,
          height: h,
          durationSec,
          fps,
          framesDir: framesDirForSize,
          waitSelector,
          workers: Math.round(asNumber("workers") ?? 1),
          transparent,
          onProgress: cliProgress,
        }).catch(async (err) => {
          if (!flags["keep-frames"]) {
            await fs.rm(framesDirForSize, { recursive: true, force: true }).catch(() => undefined);
          }
          throw err;
        });
      }

      if (shardCount <= 1 || flags["keep-frames"]) {
        await encodeFrames({
          framesDir: framesDirForSize,
          ext: result.ext,
          fps,
          outputPath: outPath,
          crf: asNumber("crf"),
          transparent,
          audioPath: cliAudio.audioPath,
          audioVolume: cliAudio.audioVolume,
          bgmPath: cliAudio.bgmPath,
          bgmVolume: cliAudio.bgmVolume,
          audioFadeIn: cliAudio.fadeIn,
          audioFadeOut: cliAudio.fadeOut,
          bgmDuck: cliAudio.bgmDuck,
          loudnorm: cliAudio.loudnorm,
          audioDurationSec: durationSec,
          subtitleFile: sizeSubtitle,
        });
      }

      if (!flags["keep-frames"]) {
        await fs.rm(framesDirForSize, { recursive: true, force: true }).catch(() => undefined);
      }
      const info = await probeVideo(outPath);
      framesTotalOut += result.frames;
      outputs.push({ output: outPath, width: w, height: h, frames: result.frames, sizeBytes: info.sizeBytes });
    }

    const elapsedSec = Math.round((Date.now() - startedAt) / 100) / 10;

    console.log(
      JSON.stringify(
        {
          ok: true,
          output: outputs[0].output,
          outputs,
          url,
          transparent,
          width,
          height,
          fps,
          durationSec,
          frames: framesTotalOut,
          sizeBytes: outputs.reduce((sum, o) => sum + o.sizeBytes, 0),
          elapsedSec,
        },
        null,
        2,
      ),
    );
    return 0;
  } finally {
    // 编码失败也要清掉帧序列与字幕中间文件，否则一次失败就留下几百 MB
    if (!flags["keep-frames"]) {
      await fs.rm(framesDir, { recursive: true, force: true }).catch(() => undefined);
    }
    await fs.rm(subtitleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/* -------------------------------- MCP 服务 -------------------------------- */

const server = new McpServer(
  { name: "mcp-video", version: VERSION },
  {
    instructions: [
      "把 Next.js 页面渲染成 MP4 的服务。出片流程固定为三步：",
      "0. 出片报错、或换到新机器第一次用，先跑 doctor 自检环境（ffmpeg 滤镜/编码器、浏览器、目录可写、页面服务），它会把修复建议一起给出来；",
      "1. check_dev_server 确认 http://localhost:3000 在跑（没跑先 npm run dev）；",
      "2. render_still 出一帧让用户确认构图；",
      "3. render_video 出片，超时返回 jobId 时用 get_render 轮询，成片在 renders 目录，可用 list_renders 找。",
      "渲染默认单任务串行（并发上限可配），后提交的会排队；不想等了用 cancel_render 取消。",
      "页面需暴露 window.__seek(tMs) 并由 t 纯函数推导画面，不要用 setTimeout / Date.now / Math.random 驱动视觉。",
    ].join("\n"),
  },
);

server.registerTool(
  "check_dev_server",
  {
    title: "检查 Next.js 服务是否可渲染",
    description: "渲染前先确认 Next.js 服务在跑。返回目标地址、HTTP 状态和处理建议。",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      page: z.string().optional().describe("要检查的路由或完整 URL，默认根路由 /"),
    },
  },
  async ({ page }) => {
    const base = resolveBaseUrl();
    let target: ResolvedTarget;
    try {
      target = await resolveTarget({ page: page ?? "/" });
    } catch (err) {
      return toolError(`❌ 参数不合法：${errorMessage(err)}`);
    }
    const started = Date.now();
    try {
      const res = await fetch(target.url, { redirect: "follow" });
      const ms = Date.now() - started;
      return {
        content: [
          {
            type: "text",
            text: res.ok
              ? `✅ 可渲染：${target.url}（HTTP ${res.status}，${ms}ms）\n可以调用 render_video 出片了。`
              : `⚠️ 服务有响应但状态异常：${target.url}（HTTP ${res.status}）\n请确认路由存在，或换一个 page 参数。`,
          },
        ],
      };
    } catch (err) {
      return toolError(
        `❌ 连不上 ${target.url}：${errorMessage(err)}\n` +
          `请在项目根目录执行 \`npm run dev\`（或 \`npm run build && npm start\`）后重试。` +
          `\n基础地址可用环境变量 VIDEO_MCP_BASE_URL 覆盖（当前 ${base}）。`,
      );
    } finally {
      await target.cleanup?.();
    }
  },
);

server.registerTool(
  "render_video",
  {
    title: "把 Next.js 页面渲染成视频",
    description:
      "【短片首选，≤15 秒】把 Next.js 页面（或任意 URL / 内联 HTML）当画布：真实 Chrome 逐帧定位动画并截图，再用 ffmpeg 编码为 H.264 MP4。逐帧定位不是录屏，所以画面稳定可复现、不卡不掉帧。页面定义 window.__seek(tMs) 可精确控制动画进度；未定义时自动定位 CSS 动画与 <video> 时间轴。**超过 15 秒或需要分段拼装时改用 render_storyboard。** 长视频会返回任务 id，用 get_render 轮询。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      page: z
        .string()
        .optional()
        .describe("Next.js 路由（如 /render/demo）或完整 URL。与 html 二选一。"),
      html: z
        .string()
        .optional()
        .describe("内联 HTML 源码，适合快速试画面，不用改项目代码。"),
      name: z.string().optional().describe("输出文件名（不含扩展名），不填按时间戳生成。"),
      size: z
        .enum(["vertical", "square", "landscape", "portrait"])
        .optional()
        .describe("尺寸预设：vertical=1080x1920（抖音）、square=1080x1080、landscape=1920x1080、portrait=1080x1350（小红书）。默认 vertical。"),
      width: z.number().int().min(64).max(4096).optional().describe("自定义宽度，需与 height 同时给"),
      height: z.number().int().min(64).max(4096).optional().describe("自定义高度，需与 width 同时给"),
      sizes: z
        .array(z.enum(["vertical", "square", "landscape", "portrait"]))
        .min(2)
        .max(4)
        .optional()
        .describe(
          "一次出多份不同比例（顺序即渲染顺序）：抖音 9:16 + 公众号横版 + 方图，一份内容三处投。给了它 size/width/height 就不生效",
        ),
      transparent: z
        .boolean()
        .optional()
        .describe(
          "透明底视频：输出 .webm（VP9 + alpha，可直接叠在实拍上），页面背景强制透明。透明底不走分片、难度较慢，没有音频时最干净",
        ),
      durationSec: z
        .number()
        .min(0.2)
        .max(180)
        .optional()
        .describe("时长（秒），默认 6。不填且给了 audioPath 时按音轨真实时长定片长（配音片首选）"),
      fps: z.number().int().min(1).max(60).optional().describe("帧率，默认 30"),
      startOffsetSec: z.number().min(0).max(3600).optional().describe("从动画第几秒开始截取，默认 0"),
      waitSelector: z.string().optional().describe("等该 CSS 选择器可见后再开拍"),
      hideSelectors: z.array(z.string()).optional().describe("额外隐藏的元素选择器"),
      audioPath: z.string().optional().describe("混入的音轨绝对路径（mp3/wav/m4a）"),
      audioVolume: z.number().min(0).max(4).optional().describe("音轨音量倍数，默认 1"),
      bgmPath: z
        .string()
        .optional()
        .describe("背景音乐绝对路径，会自动循环铺满全片并与音轨混成单轨"),
      bgmVolume: z.number().min(0).max(2).optional().describe("背景音乐音量倍数，默认 0.25（比人声低约 11dB）"),
      duckBgm: z
        .boolean()
        .optional()
        .describe("有旁白时自动压低 BGM（ducking），默认 true。纯 BGM 片无效"),
      audioFadeIn: z.number().min(0).max(10).optional().describe("开场淡入秒数，默认 0.3；0 关闭"),
      audioFadeOut: z.number().min(0).max(10).optional().describe("结尾淡出秒数，默认 0.5；0 关闭"),
      loudnorm: z
        .union([z.number().min(-30).max(-5), z.literal(false)])
        .optional()
        .describe("响度归一化目标 LUFS，默认 -14（抖音/B站等平台标准）；false 关闭"),
      subtitles: z
        .string()
        .optional()
        .describe(
          "字幕文本，SRT 或 WebVTT，直接烧进画面（不需要另装字幕软件）。例：\"1\\n00:00:01,000 --> 00:00:03,000\\n第一句字幕\"",
        ),
      subtitlesPath: z
        .string()
        .optional()
        .describe("字幕文件绝对路径（.srt / .vtt / .ass）。.ass 原样使用，其余按默认中文字体样式烧录"),
      subtitleFont: z
        .string()
        .optional()
        .describe("字幕字体名，默认按系统挑（Windows 微软雅黑 / macOS 苹方 / Linux Noto Sans CJK）"),
      crf: z.number().int().min(8).max(30).optional().describe("画质参数，越小越清晰越大，默认 18"),
      workers: z
        .number()
        .int()
        .min(1)
        .max(4)
        .optional()
        .describe("并行采集页面数，默认 1。本机实测并行反而更慢，除非机器多核够快再调大"),
      shards: z
        .number()
        .int()
        .min(1)
        .max(4)
        .optional()
        .describe(
          "分片进程数，默认 1。每片各起一个浏览器 + 一个 ffmpeg，出的分段无损拼接（实测 1080×1920 15 秒片 -25%）。4 片在 8 核机上反而变慢，超长片建议 3",
        ),
      keepFrames: z.boolean().optional().describe("是否保留中间帧，默认 false"),
      waitSec: z
        .number()
        .min(1)
        .max(240)
        .optional()
        .describe("同步等待上限（秒），默认 40。超时则先返回任务 id，避免客户端超时。"),
    },
  },
  async (args, extra) => {
    let target: ResolvedTarget;
    try {
      target = await resolveTarget(args);
    } catch (err) {
      return toolError(`❌ 参数不合法：${errorMessage(err)}`);
    }
    const { width, height } = resolveViewport(args.size, args.width, args.height);
    const fps = args.fps ?? 30;
    // 片长来源优先级：显式 durationSec > 音轨真实时长 > 默认 6 秒。    // 配音/口播片子片长几乎总该等于音轨，让调用方少写一次对不齐的数字。
    let durationSec = args.durationSec;
    let durationFrom: "explicit" | "audio" | "default" = "explicit";
    if (durationSec === undefined) {
      if (args.audioPath) {
        try {
          const probed = await probeMediaDuration(args.audioPath);
          durationSec = Math.min(180, probed);
          durationFrom = "audio";
        } catch (err) {
          return toolError(`❌ 按音轨时长定片长失败：${errorMessage(err)}`);
        }
      } else {
        durationSec = 6;
        durationFrom = "default";
      }
    }
    const stamp = Date.now();
    const id = `r${stamp.toString(36)}`;
    const baseName = slugify(args.name ?? "video");
    // 多比例一次出：给了 sizes 就按顺序各渲一份，文件名带比例后缀；否则就是单份
    const sizeList = planSizeTargets(args.sizes, args.size, args.width, args.height);
    const ext = args.transparent ? "webm" : "mp4";
    const outputPaths = sizeList.map((s) =>
      path.join(resolveOutputDir(), `${baseName}${s.tag ? `-${s.tag}` : ""}-${stamp}.${ext}`),
    );
    const outputPath = outputPaths[0];
    const framesDir = path.join(resolveWorkDir(), `frames-${id}`);
    const subtitleDir = path.join(resolveWorkDir(), `subs-${id}`);
    const shardDir = path.join(resolveWorkDir(), `shard-${id}`);
    const subtitleSource = {
      text: args.subtitles,
      filePath: args.subtitlesPath,
      font: args.subtitleFont,
    };

    // 字幕在建任务前先校验一次（解析失败要立刻报错），按第一份尺寸生成一份
    let subtitleFile: string | undefined;
    if (args.subtitles || args.subtitlesPath) {
      try {
        subtitleFile = await prepareSubtitleFile({
          ...subtitleSource,
          width,
          height,
          outDir: subtitleDir,
          fileName: subtitleFileName("subs"),
        });
      } catch (err) {
        return toolError(`❌ 字幕准备失败：${errorMessage(err)}`);
      }
    }

    const controller = new AbortController();
    const job: RenderJob = {
      id,
      status: "queued",
      url: target.url,
      outputPath,
      outputPaths: outputPaths.length > 1 ? outputPaths : undefined,
      createdAt: stamp,
      progress: { done: 0, total: Math.round(durationSec * fps) * sizeList.length },
      audioPath: args.audioPath,
      controller,
      done: Promise.resolve(),
    };

    job.done = (async () => {
      const startedAt = Date.now();
      let holdingSlot = false;
      try {
        await acquireSlot(controller.signal);
        holdingSlot = true;
        job.status = "running";
        void persistJob(job);
        // 边采边编：单页面采集且不需要留帧时，帧直接进 ffmpeg stdin，编码与截图重叠跑
        const usePipeline = (args.workers ?? 1) <= 1 && !args.keepFrames;
        // 分片并行：把帧切成 N 段连续区间，每段各起一个浏览器 + 一个 ffmpeg 管道，最后无损拼接。
        // 每片至少 60 帧（2 秒）才值得多起一个浏览器：短片的浏览器启动开销比省下的时间还多。
        const framesTotal = Math.round(durationSec * fps);
        // 透明底走 VP9 alpha，分片拼接会打断 alpha 链，固定单进程
        const requestedShards = args.transparent ? 1 : (args.shards ?? 1);
        const shardPlan = usePipeline
          ? planShards(
              framesTotal,
              requestedShards > 1 ? Math.min(requestedShards, Math.floor(framesTotal / 60)) : 1,
            )
          : [{ from: 0, to: framesTotal }];
        const useShards = shardPlan.length > 1;
        const sizeCount = sizeList.length;
        let framesDone = 0;

        for (let si = 0; si < sizeList.length; si += 1) {
          const { width: w, height: h, tag } = sizeList[si];
          const outPath = outputPaths[si];
          const suffix = tag ? `-${tag}` : "";

          // 每份尺寸的字幕要按该尺寸重新排版（字号、边距都随高度缩放）
          let sizeSubtitle = subtitleFile;
          if (subtitleSource.text || subtitleSource.filePath) {
            sizeSubtitle = await prepareSubtitleFile({
              ...subtitleSource,
              width: w,
              height: h,
              outDir: subtitleDir,
              fileName: subtitleFileName(`subs${suffix}`),
            });
          }

          const capture: CaptureOptions = {
            url: target.url,
            width: w,
            height: h,
            durationSec,
            fps,
            framesDir: `${framesDir}${suffix}`,
            waitSelector: args.waitSelector,
            hideSelectors: args.hideSelectors,
            startOffsetSec: args.startOffsetSec,
            workers: args.workers ?? 1,
            transparent: args.transparent,
            signal: controller.signal,
            onProgress: (done, _total) => {
              job.progress = {
                done: si * framesTotal + done,
                total: framesTotal * sizeCount,
              };
              // 规范：只有客户端在 _meta.progressToken 里要了进度，才允许回通知
              const progressToken = extra?._meta?.progressToken;
              if (progressToken === undefined) return;
              const step = Math.max(1, Math.round(job.progress.total / 5));
              if (job.progress.done !== job.progress.total && job.progress.done % step !== 0) return;
              void extra.sendNotification({
                method: "notifications/progress",
                params: {
                  progressToken,
                  progress: job.progress.done,
                  total: job.progress.total,
                  message: `${sizeCount > 1 ? `第 ${si + 1}/${sizeCount} 份 · ` : ""}采集 ${done}/${framesTotal} 帧`,
                },
              });
            },
          };
          const encodeOpts = {
            outputPath: outPath,
            crf: args.crf,
            transparent: args.transparent,
            audioPath: args.audioPath,
            audioVolume: args.audioVolume,
            bgmPath: args.bgmPath,
            bgmVolume: args.bgmVolume,
            bgmDuck: args.duckBgm,
            audioFadeIn: args.audioFadeIn,
            audioFadeOut: args.audioFadeOut,
            loudnorm: args.loudnorm,
            audioDurationSec: durationSec,
            subtitleFile: sizeSubtitle,
          };
          const shardDirForSize = `${shardDir}${suffix}`;
          const stepStart = Date.now();
          let captureResult: { frames: number; ext: "jpg" | "png" };
          if (useShards) {
            captureResult = await renderSharded({
              plan: shardPlan,
              capture,
              outputPath: outPath,
              shardDir: shardDirForSize,
              crf: args.crf,
              durationSec,
              subtitle: {
                text: args.subtitles,
                filePath: args.subtitlesPath,
                font: args.subtitleFont,
                outDir: subtitleDir,
                width: w,
                height: h,
              },
              audio: {
                audioPath: args.audioPath,
                audioVolume: args.audioVolume,
                bgmPath: args.bgmPath,
                bgmVolume: args.bgmVolume,
                bgmDuck: args.duckBgm,
                fadeIn: args.audioFadeIn,
                fadeOut: args.audioFadeOut,
                loudnorm: args.loudnorm,
              },
              transparent: args.transparent,
              signal: controller.signal,
            });
            await fs.rm(shardDirForSize, { recursive: true, force: true }).catch(() => undefined);
          } else if (usePipeline) {
            captureResult = await captureAndEncode({ ...capture, ...encodeOpts });
          } else {
            captureResult = await captureFrames(capture);
            await encodeFrames({
              framesDir: capture.framesDir,
              ext: captureResult.ext,
              fps,
              ...encodeOpts,
              signal: controller.signal,
            });
          }
          framesDone += captureResult.frames;
          if (!args.keepFrames) {
            await fs.rm(capture.framesDir, { recursive: true, force: true }).catch(() => undefined);
          }
          console.error(
            `[mcp-video] ${id}${suffix} ${w}x${h} ${captureResult.frames} 帧 ` +
              `${((Date.now() - stepStart) / 1000).toFixed(1)}s` +
              (useShards ? `（${shardPlan.length} 分片）` : usePipeline ? "（边采边编）" : ""),
          );
        }

        const infos = await Promise.all(outputPaths.map((p) => probeVideo(p)));
        job.frames = framesDone;
        job.sizeBytes = infos.reduce((sum, i) => sum + i.sizeBytes, 0);
        job.elapsedSec = Math.round((Date.now() - startedAt) / 100) / 10;
        job.status = "done";
        if (args.keepFrames) console.error(`[mcp-video] 中间帧保留在 ${framesDir}*`);
      } catch (err) {
        if (isCancelled(err)) {
          job.status = "cancelled";
          job.error = "已按请求取消：浏览器已关闭、帧序列已清理。";
        } else {
          job.status = "error";
          job.error = err instanceof Error ? err.message : String(err);
        }
        // 取消/失败都要收拾帧序列：一次 30 秒片的帧能到几百 MB
        if (!args.keepFrames) {
          await fs.rm(framesDir, { recursive: true, force: true }).catch(() => undefined);
          for (const s of sizeList) {
            if (s.tag) await fs.rm(`${framesDir}-${s.tag}`, { recursive: true, force: true }).catch(() => undefined);
          }
        } else {
          console.error(`[mcp-video] 渲染失败，中间帧保留在 ${framesDir}*`);
        }
        // 取消时顺手删掉可能残留的半成品文件
        if (job.status === "cancelled") {
          for (const p of outputPaths) await fs.rm(p, { force: true }).catch(() => undefined);
        }
      } finally {
        if (holdingSlot) releaseSlot();
        // 字幕中间文件与分片分段跟着帧一起收掉
        await fs.rm(subtitleDir, { recursive: true, force: true }).catch(() => undefined);
        await fs.rm(shardDir, { recursive: true, force: true }).catch(() => undefined);
        await target.cleanup?.();
        await persistJob(job);
      }
    })();

    rememberJob(job);

    const waitMs = (args.waitSec ?? 40) * 1000;
    await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, waitMs))]);

    if (job.status === "error" || job.status === "cancelled") {
      return { content: [{ type: "text", text: jobSummary(job) }], isError: true };
    }

    if (job.status !== "done") {
      const queued = job.status === "queued";
      return {
        content: [
          {
            type: "text",
            text:
              `⏳ ${queued ? "已排队" : "已开始渲染"}，任务 id：${id}\n` +
              (queued ? `前面还有 ${queuedCount()} 个任务（并发上限 ${MAX_CONCURRENT}）\n` : "") +
              `参数 ${width}x${height} · ${fps}fps · ${durationSec}s（约 ${Math.round(durationSec * fps)} 帧${durationFrom === "audio" ? "，时长取自音轨" : ""}）\n` +
              `稍后调用 get_render（jobId: ${id}）查询结果；不想等了就用 cancel_render 取消。`,
          },
        ],
      };
    }

    const mimeType = args.transparent ? "video/webm" : "video/mp4";
    return {
      content: [
        {
          type: "text",
          text:
            `${jobSummary(job)}\n` +
            `音轨：${args.audioPath ?? (args.bgmPath ? "仅 BGM" : "无")} · 字幕：${subtitleFile ? "已烧录" : "无"}` +
            (args.transparent ? " · 透明底 webm（VP9 alpha）" : "") +
            ((args.shards ?? 1) > 1 ? ` · ${args.shards} 分片并行` : "") +
            (sizeList.length > 1 ? ` · ${sizeList.length} 份比例：${sizeList.map((s) => `${s.width}x${s.height}`).join(" / ")}` : ""),
        },
        ...outputPaths.map((p) => ({
          type: "resource_link" as const,
          uri: fileUri(p),
          name: path.basename(p),
          mimeType,
          description: `渲染自 ${target.url}`,
        })),
      ],
    };
  },
);

server.registerTool(
  "render_storyboard",
  {
    title: "分镜批量出片（多段渲染 + 自动拼接）",
    description:
      "【长片用这个】一次调用出整片：按 segments 逐个渲染，再 ffmpeg 拼接成一条 MP4；每段独立编码、单独失败可重试，天然避免客户端超时。两种用法——①同一个页面续切：只给全局 page/html，各段只给 durationSec，第 N 段自动从前面累计时长处接着渲染（不用写 startOffsetSec）；②多页拼装：每段各自给 page 或 html。每段可单独配 audioPath（有任一段带音轨时，其余段自动补等长静音以保持音轨一致）。**durationSec 可省略：省略时按该段音轨的真实时长定片长**，配音片一段一句、长度自动对齐，不用手抄数字。长片会先返回 jobId，用 get_render 轮询。",
    inputSchema: {
      segments: z
        .array(
          z.object({
            page: z.string().optional().describe("该段的路由或完整 URL，省略则用全局 page"),
            html: z.string().optional().describe("该段的内联 HTML，省略则用全局 html"),
            durationSec: z
              .number()
              .min(0.2)
              .max(120)
              .optional()
              .describe("该段时长（秒）。省略时按该段 audioPath 的真实时长；两者都没有则报错"),
            startOffsetSec: z
              .number()
              .min(0)
              .max(3600)
              .optional()
              .describe("该段从页面动画的第几秒开始截，省略时续切模式下自动累计，多页模式下为 0"),
            audioPath: z.string().optional().describe("该段音轨绝对路径"),
            waitSelector: z.string().optional(),
            hideSelectors: z.array(z.string()).optional(),
            note: z.string().optional().describe("该段说明，只用于回执，如「开场标题」"),
          }),
        )
        .min(1)
        .max(20)
        .describe("分镜列表，最多 20 段"),
      page: z.string().optional().describe("全局默认页面，续切时只给这一个"),
      html: z.string().optional().describe("全局默认内联 HTML"),
      name: z.string().optional().describe("输出文件名（不含扩展名）"),
      size: z
        .enum(["vertical", "square", "landscape", "portrait"])
        .optional()
        .describe("尺寸预设，默认 vertical"),
      width: z.number().int().min(64).max(4096).optional(),
      height: z.number().int().min(64).max(4096).optional(),
      fps: z.number().int().min(1).max(60).optional().describe("帧率，默认 30"),
      crf: z.number().int().min(8).max(30).optional().describe("画质，默认 18"),
      audioPath: z
        .string()
        .optional()
        .describe("整片音轨绝对路径（各段都没配音轨时才生效）"),
      audioVolume: z.number().min(0).max(4).optional(),
      audioFadeIn: z.number().min(0).max(10).optional().describe("整片音轨开头淡入秒数，默认 0.3；0 关闭"),
      audioFadeOut: z.number().min(0).max(10).optional().describe("整片音轨结尾淡出秒数，默认 0.5；0 关闭"),
      loudnorm: z
        .union([z.number().min(-30).max(-5), z.literal(false)])
        .optional()
        .describe("整片响度归一化目标 LUFS，默认 -14；false 关闭。只在整片音轨模式生效"),
      subtitles: z
        .string()
        .optional()
        .describe("整片字幕文本（SRT/WebVTT），时间轴按全片计，会按各段时长自动切片后分别烧录"),
      subtitlesPath: z.string().optional().describe("整片字幕文件绝对路径（.srt/.vtt/.ass）"),
      subtitleFont: z.string().optional().describe("字幕字体名，默认按系统挑中文字体"),
      workers: z.number().int().min(1).max(4).optional().describe("每段并行采集页面数，默认 1"),
      transition: z
        .enum(["none", ...TRANSITION_TYPES])
        .optional()
        .describe(
          "段与段之间的转场，默认 none（硬切）。fade 最稳；fadeblack/fadewhite 适合章节切换；slide*/wipe* 适合同主题快切。会重编码一次全片，比纯拼接慢。",
        ),
      transitionSec: z
        .number()
        .min(0.1)
        .max(3)
        .optional()
        .describe("转场时长（秒），默认 0.6。总时长会按段数减少（每接一处少这么多）"),
      keepFrames: z.boolean().optional().describe("保留中间帧，默认 false"),
      waitSec: z.number().min(1).max(240).optional().describe("同步等待上限（秒），默认 40"),
    },
  },
  async (args, extra) => {
    const { segments } = args;
    // 校验失败走 isError 结果，不要 throw：抛出去客户端只看到「tool call failed」，
    // 拿不到「第几段缺 page」这种可操作的信息。
    const missing = segments
      .map((s, i) => ({ i: i + 1, s }))
      .filter(({ s }) => !s.page && !s.html && !args.page && !args.html);
    if (missing.length > 0) {
      return toolError(
        `❌ 参数不合法：第 ${missing.map(({ i }) => i).join("、")} 段既没有自己的 page/html，` +
          `也没有全局 page/html 可继承。\n` +
          `请给这些分段补 page，或在顶层传一个 page 让它们续切同一页面。`,
      );
    }

    const { width, height } = resolveViewport(args.size, args.width, args.height);
    const fps = args.fps ?? 30;
    // 每段片长：显式 durationSec 优先；没给就取该段音轨真实时长（配音片每段长度=该句时长）。
    // 提前算好，后面所有累计时长、字幕切片、转场 offset 都基于同一份数字，不会各算各的。
    const segDurations: number[] = [];
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (seg.durationSec !== undefined) {
        segDurations.push(seg.durationSec);
        continue;
      }
      if (!seg.audioPath) {
        return toolError(
          `❌ 第 ${i + 1} 段既没给 durationSec，也没给 audioPath，无法确定这一段多长。\n` +
            `配音片给 audioPath（自动按音轨时长）；纯画面片给 durationSec。`,
        );
      }
      try {
        segDurations.push(Math.min(120, await probeMediaDuration(seg.audioPath)));
      } catch (err) {
        return toolError(`❌ 第 ${i + 1} 段按音轨定时长失败：${errorMessage(err)}`);
      }
    }
    const segs = segments.map((s, i) => ({ ...s, durationSec: segDurations[i] }));
    const audioDriven = segments.map((s) => s.durationSec === undefined);
    const stamp = Date.now();
    const id = `sb${stamp.toString(36)}`;
    const outputPath = path.join(
      resolveOutputDir(),
      `${slugify(args.name ?? "storyboard")}-${stamp}.mp4`,
    );
    const workRoot = path.join(resolveWorkDir(), id);

    const controller = new AbortController();
    const job: RenderJob = {
      id,
      status: "queued",
      url: `分镜 · ${segs.length} 段`,
      outputPath,
      createdAt: stamp,
      progress: { done: 0, total: segs.reduce((sum, s) => sum + Math.round(s.durationSec * fps), 0) },
      controller,
      done: Promise.resolve(),
    };

    const totalSegments = segs.length;

    job.done = (async () => {
      const startedAt = Date.now();
      let globalTarget: ResolvedTarget | undefined;
      let holdingSlot = false;
      try {
        await acquireSlot(controller.signal);
        holdingSlot = true;
        job.status = "running";
        void persistJob(job);
        // 流水线模式不再由 captureFrames 顺带建目录，分段成片的父目录得自己建
        await fs.mkdir(workRoot, { recursive: true });
        if (args.page || args.html) globalTarget = await resolveTarget(args);
        const hasSegmentAudio = segs.some((s) => Boolean(s.audioPath));

        const segmentFiles: string[] = [];
        let cumulative = 0;

        for (let i = 0; i < segs.length; i += 1) {
          const seg = segs[i];
          const ownTarget = seg.page || seg.html ? await resolveTarget(seg) : undefined;
          const target = ownTarget ?? globalTarget;
          if (!target) throw new Error(`第 ${i + 1} 段找不到可渲染的页面。`);

          const usingGlobal = !ownTarget;
          const startOffsetSec = seg.startOffsetSec ?? (usingGlobal ? cumulative : 0);
          const segFramesDir = path.join(workRoot, `seg-${i + 1}`);
          const segOutput = path.join(workRoot, `seg-${i + 1}.mp4`);

          // 整片字幕按段切片：窗口就是该段在全片里的时间区间
          let segSubtitle: string | undefined;
          if (args.subtitles || args.subtitlesPath) {
            segSubtitle = await prepareSubtitleFile({
              text: args.subtitles,
              filePath: args.subtitlesPath,
              font: args.subtitleFont,
              width,
              height,
              outDir: path.join(workRoot, "subs"),
              fileName: subtitleFileName(`seg-${i + 1}`),
              window: { startSec: cumulative, durationSec: seg.durationSec },
            });
          }

          try {
            // 每段同样走"边采边编"：分段越多省得越多，且不再往磁盘堆几百 MB 帧
            const segPipeline = (args.workers ?? 1) <= 1 && !args.keepFrames;
            const segCapture = {
              url: target.url,
              width,
              height,
              durationSec: seg.durationSec,
              fps,
              framesDir: segFramesDir,
              waitSelector: seg.waitSelector,
              hideSelectors: seg.hideSelectors,
              startOffsetSec,
              workers: args.workers ?? 1,
              signal: controller.signal,
              onProgress: (done: number, _total: number) => {
                const before = segs
                  .slice(0, i)
                  .reduce((sum, s) => sum + Math.round(s.durationSec * fps), 0);
                job.progress = { done: before + done, total: job.progress.total };
                // 与 render_video 统一：只有客户端传了 progressToken 才允许发通知，
                // 按全片进度约每 10% 报一次，而不是每段结束时才报。
                const progressToken = extra?._meta?.progressToken;
                if (progressToken === undefined) return;
                const step = Math.max(1, Math.round(job.progress.total / 10));
                const overall = job.progress.done;
                if (overall !== job.progress.total && overall % step !== 0) return;
                void extra.sendNotification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: overall,
                    total: job.progress.total,
                    message: `第 ${i + 1}/${totalSegments} 段 · ${overall}/${job.progress.total} 帧`,
                  },
                });
              },
            };
            const segEncode = {
              outputPath: segOutput,
              crf: args.crf,
              audioPath: seg.audioPath,
              audioVolume: args.audioVolume,
              silenceSec: hasSegmentAudio && !seg.audioPath ? seg.durationSec : undefined,
              trimSec: seg.durationSec,
              // 分镜逐段不做淡入淡出：每段都淡一下，成片会一段一顿
              audioFadeIn: 0,
              audioFadeOut: 0,
              // 响度归一化逐段做会让音量在段与段之间跳，整体拼完再归一
              loudnorm: false as const,
              audioDurationSec: seg.durationSec,
              subtitleFile: segSubtitle,
            };

            const captureResult = segPipeline
              ? await captureAndEncode({ ...segCapture, ...segEncode })
              : await captureFrames(segCapture);
            if (!segPipeline) {
              await encodeFrames({
                framesDir: segFramesDir,
                ext: captureResult.ext,
                fps,
                ...segEncode,
                signal: controller.signal,
              });
            }

            segmentFiles.push(segOutput);
          } finally {
            cumulative += seg.durationSec;
            await ownTarget?.cleanup?.();
          }
        }

        const concatPath = path.join(workRoot, "concat.mp4");
        const transition =
          args.transition && args.transition !== "none" && segs.length > 1
            ? args.transition
            : undefined;

        if (transition) {
          // 转场必须重编码全片：xfade 要求每段重新解码后逐帧混合
          await concatWithTransition({
            segments: segs.map((s, i) => ({
              path: segmentFiles[i],
              durationSec: s.durationSec,
            })),
            outputPath: concatPath,
            transition,
            transitionSec: args.transitionSec ?? 0.6,
            // 只有各段自带音轨时才建音频链；整片音轨是拼完再混，走 muxAudio
            hasAudio: hasSegmentAudio,
            fps,
            crf: args.crf,
            signal: controller.signal,
          });
        } else {
          await concatSegments({
            segments: segmentFiles,
            listPath: path.join(workRoot, "list.txt"),
            outputPath: concatPath,
          });
        }

        if (args.audioPath && !hasSegmentAudio) {
          // 整片混音：淡入淡出与响度归一化在这一步统一做（分段编码时全部关掉）。
          // 片长直接量拼好的成片，转场吃掉的那点时长也算得准。
          const concatSec = await probeMediaDuration(concatPath).catch(() => undefined);
          await muxAudio({
            videoPath: concatPath,
            audioPath: args.audioPath,
            outputPath,
            volume: args.audioVolume,
            fadeInSec: args.audioFadeIn,
            fadeOutSec: args.audioFadeOut,
            durationSec: concatSec ?? segs.reduce((sum, s) => sum + s.durationSec, 0),
            loudnormLufs: args.loudnorm,
          });
        } else {
          await fs.rename(concatPath, outputPath).catch(async () => {
            await fs.copyFile(concatPath, outputPath);
            await fs.rm(concatPath, { force: true });
          });
        }

        const info = await probeVideo(outputPath);
        job.frames = segs.reduce((sum, s) => sum + Math.round(s.durationSec * fps), 0);
        job.sizeBytes = info.sizeBytes;
        job.elapsedSec = Math.round((Date.now() - startedAt) / 100) / 10;
        job.status = "done";
        console.error(
          `[mcp-video] ${id} ${totalSegments} 段 / ${job.frames} 帧，总耗时 ${job.elapsedSec}s`,
        );
        if (!args.keepFrames) await fs.rm(workRoot, { recursive: true, force: true });
      } catch (err) {
        if (isCancelled(err)) {
          job.status = "cancelled";
          job.error = "已按请求取消：正在跑的浏览器/ffmpeg 已被终止，分段与帧已清理。";
        } else {
          job.status = "error";
          job.error = err instanceof Error ? err.message : String(err);
        }
        // 失败时把已渲染的分段与帧一起收掉，只保留 keepFrames 明确要求的情况
        if (!args.keepFrames) {
          await fs.rm(workRoot, { recursive: true, force: true }).catch(() => undefined);
        } else {
          console.error(`[mcp-video] 分镜失败，中间产物保留在 ${workRoot}`);
        }
        if (job.status === "cancelled") await fs.rm(outputPath, { force: true }).catch(() => undefined);
      } finally {
        if (holdingSlot) releaseSlot();
        await globalTarget?.cleanup?.();
        await persistJob(job);
      }
    })();

    rememberJob(job);
    await Promise.race([
      job.done,
      new Promise((resolve) => setTimeout(resolve, (args.waitSec ?? 40) * 1000)),
    ]);

    const plan = segs
      .map(
        (s, i) =>
          `${i + 1}. ${s.note ?? s.page ?? (s.html ? "内联 HTML" : "续切")} · ${s.durationSec}s` +
          (audioDriven[i] ? "（音轨）" : ""),
      )
      .join("\n");
    const transitionNote =
      args.transition && args.transition !== "none" && segs.length > 1
        ? `\n转场：${args.transition} ${(args.transitionSec ?? 0.6).toFixed(2)}s（总时长约 ${(
            segs.reduce((sum, s) => sum + s.durationSec, 0) -
            (segs.length - 1) * (args.transitionSec ?? 0.6)
          ).toFixed(1)}s）`
        : "";

    if (job.status === "error") {
      return { content: [{ type: "text", text: `❌ 分镜渲染失败\n${job.error}` }], isError: true };
    }

    if (job.status === "cancelled") {
      return { content: [{ type: "text", text: jobSummary(job) }], isError: true };
    }

    if (job.status !== "done") {
      const queued = job.status === "queued";
      return {
        content: [
          {
            type: "text",
            text:
              `⏳ ${queued ? "已排队" : "分镜渲染已开始"}，任务 id：${id}\n${plan}\n` +
              (queued ? `前面还有 ${queuedCount()} 个任务（并发上限 ${MAX_CONCURRENT}）\n` : "") +
              `共 ${job.progress.total} 帧 · ${width}x${height} · ${fps}fps\n` +
              `稍后调用 get_render（jobId: ${id}）取成片；不想等了用 cancel_render 取消。`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: `${jobSummary(job)}\n分镜：\n${plan}${transitionNote}`,
        },
        {
          type: "resource_link",
          uri: fileUri(outputPath),
          name: path.basename(outputPath),
          mimeType: "video/mp4",
          description: transitionNote
            ? `${totalSegments} 段分镜 + ${args.transition} 转场`
            : `${totalSegments} 段分镜拼接`,
        },
      ],
    };
  },
);

server.registerTool(
  "get_render",
  {
    title: "查询渲染任务",
    description: "按 jobId 查渲染进度与成片路径。任务完成后返回视频文件。status 可能是 queued / running / done / cancelled / error。",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      jobId: z.string().describe("render_video 返回的任务 id"),
    },
    outputSchema: {
      jobId: z.string(),
      status: z.enum(["queued", "running", "done", "cancelled", "error"]),
      progress: z.object({ done: z.number(), total: z.number() }),
      frames: z.number().optional(),
      sizeBytes: z.number().optional(),
      elapsedSec: z.number().optional(),
      outputPath: z.string(),
      url: z.string(),
      error: z.string().optional(),
    },
  },
  async ({ jobId }) => {
    if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
      return toolError(`❌ 任务 id 不合法：${jobId}`);
    }
    // 内存优先，未命中回读磁盘记录（进程重启、客户端重连后仍能查到成片）
    const job = jobs.get(jobId) ?? (await loadJobFromDisk(jobId));
    if (!job) {
      return {
        content: [
          {
            type: "text",
            text:
              `找不到任务 ${jobId}。任务记录保留 14 天，过期或被清理后无法按 id 查；\n` +
              `成片本身还在输出目录，用 list_renders 找。`,
          },
        ],
        isError: true,
      };
    }

    const data = {
      jobId: job.id,
      status: job.status,
      progress: { done: job.progress.done, total: job.progress.total },
      frames: job.frames,
      sizeBytes: job.sizeBytes,
      elapsedSec: job.elapsedSec,
      outputPath: job.outputPath,
      url: job.url,
      error: job.error,
    };

    if (job.status !== "done") {
      return { content: [{ type: "text", text: jobSummary(job) }], structuredContent: data };
    }
    return {
      content: [
        { type: "text", text: jobSummary(job) },
        {
          type: "resource_link",
          uri: fileUri(job.outputPath),
          name: path.basename(job.outputPath),
          mimeType: "video/mp4",
          description: `渲染自 ${job.url}`,
        },
      ],
      structuredContent: data,
    };
  },
);

server.registerTool(
  "cancel_render",
  {
    title: "取消渲染任务",
    description:
      "取消排队中或正在跑的渲染任务（含分镜）。排队中的会直接从队列剔除；在跑的会关掉浏览器、杀掉 ffmpeg，并清理帧序列与半成品文件。已完成的成片不会被删除。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      jobId: z.string().describe("要取消的任务 id（render_video / render_storyboard 返回的那个）"),
    },
  },
  async ({ jobId }) => {
    if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
      return toolError(`❌ 任务 id 不合法：${jobId}`);
    }
    const job = jobs.get(jobId);
    if (!job) {
      // 磁盘上有记录但不在内存 = 本进程没在跑它
      const persisted = await loadJobFromDisk(jobId);
      if (!persisted) return toolError(`❌ 找不到任务 ${jobId}`);
      return {
        content: [
          {
            type: "text",
            text:
              `任务 ${jobId} 当前状态是 ${persisted.status}，没有可取消的进行中任务。\n` +
              (persisted.status === "done" ? `成片：${persisted.outputPath}` : "可以用 get_render 看详情。"),
          },
        ],
      };
    }

    if (job.status === "done") {
      return {
        content: [
          { type: "text", text: `任务 ${jobId} 已经完成了，不需要取消。\n成片：${job.outputPath}` },
        ],
      };
    }
    if (job.status === "error" || job.status === "cancelled") {
      return { content: [{ type: "text", text: jobSummary(job) }] };
    }

    const wasQueued = job.status === "queued";
    job.error = wasQueued
      ? "已按请求取消（还没开始跑，直接从队列移除）。"
      : "已按请求取消：浏览器已关闭，ffmpeg 已终止。";
    job.controller?.abort();

    // 等它真正收尾（关浏览器、杀 ffmpeg、清帧）再回话，避免用户马上重发又抢到脏状态
    const settled = await Promise.race([
      job.done.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 15_000)),
    ]);

    return {
      content: [
        {
          type: "text",
          text:
            `${settled ? "✅" : "⏳"} ${wasQueued ? "已从队列移除" : "已中止"}任务 ${jobId}\n` +
            `状态：${job.status}${settled ? "" : `（还在收尾，稍后用 get_render 确认）`}\n` +
            `帧序列与半成品已清理；正在跑别的任务时名额已释放。`,
        },
      ],
    };
  },
);

server.registerTool(
  "clean_renders",
  {
    title: "清理成片目录",
    description:
      "按「配额 + 保留天数」清理输出目录里的旧成片，顺带收掉崩溃残留的帧/分段临时目录。两道保险：最新的若干文件永不动、不是本服务命名的文件永不动（用户自己放进来的东西不会被删）。建议先用 dryRun=true 看清单再真删。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      dryRun: z.boolean().optional().describe("默认 false。true 只列清单不删文件"),
      quotaGb: z.number().min(0).max(500).optional().describe("配额（GB），0 表示不限；默认取环境变量或 5"),
      keepDays: z.number().min(0).max(3650).optional().describe("多少天内不动，默认 7"),
      keepLatest: z.number().int().min(1).max(500).optional().describe("保底保留最新几个，默认 10"),
    },
  },
  (args) => {
    const config = resolveCleanConfig({
      ...(args.quotaGb !== undefined ? { quotaBytes: Math.round(args.quotaGb * 1024 ** 3) } : {}),
      ...(args.keepDays !== undefined ? { keepDays: args.keepDays } : {}),
      ...(args.keepLatest !== undefined ? { keepLatest: args.keepLatest } : {}),
    });
    try {
      const result = cleanOutputs(config, { dryRun: args.dryRun ?? false });
      return {
        content: [{ type: "text", text: formatCleanResult(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return toolError(`❌ 清理失败：${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "doctor",
  {
    title: "环境自检",
    description:
      "出片前先自检：ffmpeg 版本与字幕/转场滤镜、编码器、浏览器、输出与临时目录可写性及剩余空间、页面服务是否连得上、并发上限、遗留任务记录。返回逐项结论与修复建议，不会改动任何东西。",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      json: z.boolean().optional().describe("返回 JSON 而不是排版好的文本"),
    },
  },
  async ({ json }) => {
    const report = await runDoctor(VERSION);
    return {
      content: [
        {
          type: "text",
          text: json ? JSON.stringify(report, null, 2) : formatDoctorReport(report),
        },
      ],
      structuredContent: report as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  "render_still",
  {
    title: "渲染单帧静图",
    description:
      "只截某个时刻的一帧 PNG，出片前跟用户确认构图用。参数与 render_video 基本一致，另加 atSec。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      page: z.string().optional().describe("Next.js 路由或完整 URL"),
      html: z.string().optional().describe("内联 HTML"),
      size: z.enum(["vertical", "square", "landscape", "portrait"]).optional().describe("尺寸预设，默认 vertical"),
      width: z.number().int().min(64).max(4096).optional(),
      height: z.number().int().min(64).max(4096).optional(),
      atSec: z.number().min(0).max(3600).optional().describe("截取时刻（秒），默认 0"),
      name: z.string().optional().describe("输出文件名（不含扩展名）"),
      waitSelector: z.string().optional(),
      hideSelectors: z.array(z.string()).optional(),
    },
  },
  async (args) => {
    let target: ResolvedTarget;
    try {
      target = await resolveTarget(args);
    } catch (err) {
      return toolError(`❌ 参数不合法：${errorMessage(err)}`);
    }
    const { width, height } = resolveViewport(args.size, args.width, args.height);
    const stillPath = path.join(resolveOutputDir(), `${slugify(args.name ?? "still")}-${Date.now()}.png`);

    try {
      await captureStill(
        {
          url: target.url,
          width,
          height,
          outPath: stillPath,
          waitSelector: args.waitSelector,
          hideSelectors: args.hideSelectors,
        },
        args.atSec ?? 0,
      );
      const stat = await fs.stat(stillPath);
      return {
        content: [
          {
            type: "text",
            text: `🖼 静帧已生成：${stillPath}（${width}x${height}，${formatMB(stat.size)}）`,
          },
          {
            type: "resource_link",
            uri: fileUri(stillPath),
            name: path.basename(stillPath),
            mimeType: "image/png",
            description: `渲染自 ${target.url}`,
          },
        ],
      };
    } catch (err) {
      return toolError(
        `❌ 静帧渲染失败（${target.url}）：${errorMessage(err)}\n` +
          `常见原因：Next.js 服务没起（先跑 npm run dev）、waitSelector 等不到元素、Chrome 未安装。`,
      );
    } finally {
      await target.cleanup?.();
    }
  },
);

server.registerTool(
  "list_renders",
  {
    title: "列出已生成的视频",
    description: "列出输出目录里的成片与静帧，按时间倒序。",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      limit: z.number().int().min(1).max(100).optional().describe("最多返回条数，默认 20"),
    },
  },
  async ({ limit }) => {
    const dir = resolveOutputDir();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      return toolError(
        `❌ 读不到输出目录 ${dir}：${errorMessage(err)}\n` +
          `目录不存在时先随便出一次片，或用环境变量 VIDEO_MCP_OUTPUT_DIR 指定一个可写目录。`,
      );
    }
    const files = await Promise.all(
      entries
        .filter((e) => e.isFile() && /\.(mp4|png|mov)$/i.test(e.name))
        .map(async (e) => {
          const full = path.join(dir, e.name);
          const stat = await fs.stat(full);
          return { full, name: e.name, size: stat.size, mtime: stat.mtimeMs };
        }),
    );
    files.sort((a, b) => b.mtime - a.mtime);
    const picked = files.slice(0, limit ?? 20);

    if (picked.length === 0) {
      return { content: [{ type: "text", text: `输出目录还没有产物：${dir}` }] };
    }

    return {
      content: [
        {
          type: "text",
          text: `📁 ${dir}\n${picked
            .map(
              (f, i) =>
                `${i + 1}. ${f.name} · ${formatMB(f.size)} · ${new Date(f.mtime).toLocaleString("zh-CN")}`,
            )
            .join("\n")}`,
        },
      ],
    };
  },
);

/** 输出目录里最新的一个 mp4，给没传路径的抽帧调用兜底 */
async function latestVideo(): Promise<string | undefined> {
  try {
    const dir = resolveOutputDir();
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const files = await Promise.all(
      entries
        .filter((e) => e.isFile() && /\.mp4$/i.test(e.name))
        .map(async (e) => {
          const full = path.join(dir, e.name);
          const stat = await fs.stat(full);
          return { full, mtime: stat.mtimeMs };
        }),
    );
    files.sort((a, b) => b.mtime - a.mtime);
    return files[0]?.full;
  } catch {
    return undefined;
  }
}

server.registerTool(
  "extract_frames",
  {
    title: "从成片抽帧（封面 / 关键帧）",
    description:
      "从已经渲染好的 MP4 里按时间点抽帧出 PNG/JPG，用来做封面、截关键画面或核对成片。纯 ffmpeg，不起 Chrome、不依赖站点，秒级返回。不传 videoPath 时默认取输出目录里最新的成片。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      videoPath: z
        .string()
        .optional()
        .describe("成片绝对路径。省略时按 jobId 找，再省略就取输出目录里最新的 mp4"),
      jobId: z.string().optional().describe("render_video / render_storyboard 返回的任务 id"),
      atSec: z
        .array(z.number().min(0).max(36000))
        .max(10)
        .optional()
        .describe("抽帧时刻（秒），可传多个，默认 [1]（避开片头淡入）"),
      name: z.string().optional().describe("输出文件名前缀，默认 cover"),
      format: z.enum(["png", "jpg"]).optional().describe("图片格式，默认 png；做封面上传用 jpg 体积更小"),
    },
  },
  async (args) => {
    let video = args.videoPath;
    if (!video && args.jobId) {
      if (!/^[A-Za-z0-9_-]+$/.test(args.jobId)) return toolError(`❌ 任务 id 不合法：${args.jobId}`);
      const job = jobs.get(args.jobId) ?? (await loadJobFromDisk(args.jobId));
      if (!job) {
        return toolError(`❌ 找不到任务 ${args.jobId}。可以直接传 videoPath，或用 list_renders 看看成片在哪。`);
      }
      if (job.status !== "done") {
        return toolError(`❌ 任务 ${args.jobId} 当前状态是 ${job.status}，还没有成片可抽帧。`);
      }
      video = job.outputPath;
    }
    if (!video) video = await latestVideo();
    if (!video) {
      return toolError(
        `❌ 还没法确定要抽哪条视频：输出目录 ${resolveOutputDir()} 里没有 mp4。\n` +
          `先 render_video 出一片，或直接传 videoPath。`,
      );
    }
    try {
      await fs.access(video);
    } catch {
      return toolError(`❌ 视频文件不存在：${video}`);
    }

    const ats = args.atSec?.length ? args.atSec : [1];
    const format = args.format ?? "png";
    const ext = format === "jpg" ? "jpg" : "png";
    const stamp = Date.now();
    const base = slugify(args.name ?? "cover");
    const saved: { path: string; at: number }[] = [];

    try {
      for (const at of ats) {
        const tag = String(at).replace(/\./g, "p");
        const outPath = path.join(resolveOutputDir(), `${base}-${tag}s-${stamp}.${ext}`);
        await extractFrame({ videoPath: video, atSec: at, outPath, format });
        saved.push({ path: outPath, at });
      }
    } catch (err) {
      return toolError(`❌ 抽帧失败：${errorMessage(err)}`);
    }

    return {
      content: [
        {
          type: "text",
          text:
            `🖼 抽帧完成（${path.basename(video)}）\n` +
            saved.map((s) => `${s.at}s → ${s.path}`).join("\n"),
        },
        ...saved.map((s) => ({
          type: "resource_link" as const,
          uri: fileUri(s.path),
          name: path.basename(s.path),
          mimeType: format === "jpg" ? "image/jpeg" : "image/png",
          description: `来自 ${path.basename(video)} 第 ${s.at}s`,
        })),
      ],
    };
  },
);

/** 让智能体知道出片约定，不用每次翻文档 */
server.registerResource(
  "render-guide",
  "mcp-video://guide",
  {
    title: "出片约定与动画时钟",
    description: "怎么写出可在 MCP 里精确出片的 Next.js 页面",
    mimeType: "text/markdown",
  },
  (uri) => ({
    contents: [
      {
        uri: uri.href,
        mimeType: "text/markdown",
        text: [
          "# 出片约定",
          "",
          "1. 页面放 `src/app/render/<场景>/page.tsx`，必须是 `\"use client\"` 客户端组件。",
          "2. 暴露全局时钟：`window.__seek = (tMs) => setT(tMs)`。所有画面状态都由 `t` 纯函数推导。",
          "3. 不要用 `setTimeout` / `Date.now()` / `Math.random()` 驱动画面；随机值用固定种子哈希。",
          "4. 字体与图片会自动等待就绪；有异步图表时用 `waitSelector` 兜底。",
          "5. 先 `render_still` 给用户确认构图，再 `render_video` 出片。",
          "6. 配乐直接把音频绝对路径传给 `audioPath`，会混成单轨 MP4；默认带 0.3 秒淡入、0.5 秒淡出、−14 LUFS 响度归一化，配了 `bgmPath` 时人声出现会自动压低 BGM，一般不用再调。",
          "7. 时长超过 15 秒时用 `waitSec` 小一点，先拿 jobId 再用 get_render 轮询。",
        ].join("\n"),
      },
    ],
  }),
);

/* -------------------------------- 提示词模板 -------------------------------- */
/* 客户端里输入 / 就能看到这些模板，避免每次手写调用参数 */

server.registerPrompt(
  "vertical_video",
  {
    title: "一句话出竖版视频（抖音/小红书）",
    description: "把一段文字或一个想法做成 1080x1920 竖版短视频：先确认构图，再出片。",
    argsSchema: {
      topic: z.string().describe("视频要讲的内容，一两句话即可"),
      seconds: z.string().optional().describe("期望时长（秒），默认 10"),
    },
  },
  ({ topic, seconds }) => {
    const sec = seconds ?? "10";
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `帮我做一个 ${sec} 秒的竖版短视频，主题：${topic}`,
              "",
              "按这个顺序做，不要跳步：",
              "1. `check_dev_server` 确认 localhost:3000 在跑；没跑就提示我先 `npm run dev`，不要自己乱改项目。",
              "2. 用 `render_still`（size=vertical）先出一帧关键画面给我看，我确认后再继续。",
              "3. 用 `render_video` 出片：size=vertical、fps=30、durationSec=" +
                sec +
                "、waitSec=30。超时返回 jobId 就用 `get_render` 轮询，别重复提交。",
              "4. 出片后告诉我成片绝对路径、分辨率、时长、体积。",
              "",
              "如果现有页面都不合适，用 `html` 参数写一段内联 HTML 动画（亮色背景、大字号、元素由时间纯函数推导），",
              "不要为此新增 Next.js 路由，除非我明确说要长期复用。",
            ].join("\n"),
          },
        },
      ],
    };
  },
);

server.registerPrompt(
  "storyboard_from_script",
  {
    title: "把文案拆成分镜一次出长片",
    description: "给一段文案/解说词，自动拆成 3–8 段分镜，用 render_storyboard 一次渲染拼接。",
    argsSchema: {
      script: z.string().describe("文案或解说词，工具会按语义切段"),
      page: z.string().optional().describe("要渲染的页面路由，如 /render/demo"),
    },
  },
  ({ script, page }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            "把下面这段文案做成一条完整视频，用 `render_storyboard` 一次调用出片（不要一段一段调 render_video）。",
            "",
            "文案：",
            script,
            "",
            page ? `页面：${page}` : "页面：先帮我从项目里找一个合适的 /render/* 路由；没有的话用内联 html 写。",
            "",
            "分镜规则：",
            "- 按语义切成 3–8 段，每段 3–8 秒，总时长不超过 60 秒；",
            "- 每段都写 note（中文，说明这段画面在讲什么），方便我核对；",
            "- 同一页面时就只在顶层给一次 page，各段只给 durationSec，让第 N 段自动接着渲染；",
            "- 先把分镜表和预计总时长发我看，我同意再真正调用工具。",
            "",
            "调用后用 get_render 轮询，完成后报成片路径与总时长。",
          ].join("\n"),
        },
      },
    ],
  }),
);

server.registerPrompt(
  "quick_motion_html",
  {
    title: "不改项目，用内联 HTML 快速出动画片",
    description: "纯提示词出片：让智能体现场写一段 HTML 动画并渲染，适合试效果、做片头尾板。",
    argsSchema: {
      idea: z.string().describe("想要什么画面，一句话"),
    },
  },
  ({ idea }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: [
            `用内联 HTML 做一个动画短片：${idea}`,
            "",
            "要求：",
            "- 直接调用 `render_video` 并传 `html` 参数，不要去改 Next.js 项目里的文件；",
            "- 单个 HTML 文件、内联 CSS、不引外部资源（字体用系统字体，图标用字符或 CSS 画）；",
            "- 动画必须由时间纯函数推导：用 CSS @keyframes 或 `window.__seek(tMs)` 直接改样式，",
            "  禁止 setTimeout/随机数驱动画面，否则逐帧截图会闪；",
            "- 先渲染一帧（atSec 取等价参数）给我看，再出 6–10 秒成片。",
          ].join("\n"),
        },
      },
    ],
  }),
);

async function main() {
  const sub = process.argv[2];
  if (sub === "clean") {
    const argv = process.argv.slice(3);
    const flag = (name: string) => {
      const i = argv.indexOf(`--${name}`);
      return i === -1 ? undefined : argv[i + 1];
    };
    const numFlag = (name: string) => {
      const v = flag(name);
      const n = Number(v);
      return v !== undefined && Number.isFinite(n) ? n : undefined;
    };
    const quotaGb = numFlag("quota-gb");
    const keepDays = numFlag("days");
    const keepLatest = numFlag("keep-latest");
    const config = resolveCleanConfig({
      ...(quotaGb !== undefined ? { quotaBytes: Math.round(quotaGb * 1024 ** 3) } : {}),
      ...(keepDays !== undefined ? { keepDays } : {}),
      ...(keepLatest !== undefined ? { keepLatest } : {}),
    });
    const result = cleanOutputs(config, { dryRun: argv.includes("--dry-run") });
    if (argv.includes("--json")) console.log(JSON.stringify(result, null, 2));
    else console.log(formatCleanResult(result));
    process.exitCode = 0;
    return;
  }
  if (sub === "doctor") {
    const json = process.argv.includes("--json");
    const report = await runDoctor(VERSION);
    if (json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDoctorReport(report));
    process.exitCode = report.summary.fail > 0 ? 1 : 0;
    return;
  }
  if (sub === "render" || sub === "still" || sub === "poster") {
    process.exitCode = await runCli(sub, process.argv.slice(3));
    return;
  }
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(
      [
        "mcp-video —— 把 Next.js 页面渲染成 MP4 的 MCP 服务",
        "",
        "用法：",
        "  node dist/index.js                （stdio 传输，供 Claude Code / Cursor 调用）",
        "  node dist/index.js render --page /render/demo --duration auto --name demo",
        "  node dist/index.js still  --page /render/demo --at 2 --name cover",
        "  node dist/index.js poster --video renders/demo.mp4 --at 3 --format jpg --name cover",
        "  node dist/index.js doctor             （环境自检：ffmpeg / 浏览器 / 目录 / 页面服务）",
        "  node dist/index.js doctor --json      （机器可读，供脚本判退出码）",
        "  node dist/index.js clean --dry-run    （清理配额演练：先看会删什么）",
        "  node dist/index.js clean              （按 配额/保留天数 真删，保底留最新 10 个）",
        "",
        "命令行的 render 参数：--page --duration(秒 / auto=页面声明 / audio=音轨时长) --fps --size --sizes(vertical,square,landscape 逗号分隔，多比例一次出) --transparent(透明底 webm) --name --out-dir --crf --audio --volume --bgm --bgm-volume --audio-fade-in --audio-fade-out --no-duck --loudnorm(-14) --no-loudnorm --shards --subtitles --subtitle-font --wait-selector --workers --keep-frames",
        "命令行的 poster 参数：--video --at --format(png/jpg) --name --out-dir",
        "命令行的 clean 参数：--dry-run --quota-gb --days --keep-latest --json",
        "",
        "环境变量：",
        "  VIDEO_MCP_BASE_URL    Next.js 服务地址，默认 http://localhost:3000",
        "  VIDEO_MCP_OUTPUT_DIR  成片输出目录，默认 ./renders",
        "  VIDEO_MCP_WORK_DIR    临时帧目录，默认 系统临时目录/mcp-video",
        "  VIDEO_MCP_OUTPUT_QUOTA_GB  成片目录配额，默认 5（0 = 不限）",
        "  VIDEO_MCP_OUTPUT_KEEP_DAYS 多少天的成片不动，默认 7",
        "  VIDEO_MCP_KEEP_LATEST      保底保留最新几个成片，默认 10",
        "  VIDEO_MCP_MAX_CONCURRENCY  同时渲染上限，默认 1",
        "  CHROME_PATH           浏览器可执行文件，默认自动探测 Chrome/Edge",
        "  FFMPEG_PATH           ffmpeg 路径，默认走 PATH",
      ].join("\n") + "\n",
    );
    return;
  }

  await pruneJobRecords();
  // 启动时顺手清一次：只按保留天数与配额删旧成片，正在跑的新文件不会碰到
  try {
    const cleaned = cleanOutputs(resolveCleanConfig());
    if (cleaned.deleted.length > 0 || cleaned.removedWorkDirs.length > 0) {
      console.error(
        `[mcp-video] 启动清理：删 ${cleaned.deleted.length} 个旧成片（${(
          cleaned.deletedBytes / 1024 ** 2
        ).toFixed(1)} MB），清 ${cleaned.removedWorkDirs.length} 个残留临时目录`,
      );
    }
  } catch (err) {
    console.error(`[mcp-video] 启动清理跳过：${errorMessage(err)}`);
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[mcp-video] v${VERSION} 已就绪（stdio）`);
}

main().catch((err) => {
  console.error("[mcp-video] 启动失败：", err);
  process.exit(1);
});




