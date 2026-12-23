#!/usr/bin/env node
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import * as http from "node:http";
import type { IncomingMessage } from "node:http";
import fsSync from "node:fs";
import { randomUUID } from "node:crypto";
import type { CallToolResult, GetTaskResult } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  InMemoryTaskMessageQueue,
} from "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js";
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
  planAutoShards,
  planShards,
  planSizeTargets,
  resolveViewport,
  resolveFrameSync,
  SIZE_PRESETS,
  probePageDuration,
  probeMediaDuration,
  probeVideo,
  TRANSITION_TYPES,
  TRANSPARENT_FORMATS,
  resolveTransparentFormat,
  type CaptureOptions,
  type SizePreset,
  type TransparentFormat,
} from "./render.js";
import { idempotencyIdentity } from "./idempotency.js";
import { capturePageAudio } from "./page-audio.js";
import { forwardAbort } from "./abort.js";
import {
  bearerAuthorized,
  corsHeaders,
  hostAllowed,
  originAllowed,
  parseCsvList,
  positiveNumberEnv,
  queryTokenAuthorized,
  rateLimitAllowed,
  type RateLimitBucket,
} from "./http.js";
import { estimateRender, resolveBudget } from "./estimate.js";
import {
  mcpAppResourceUri,
  previewAppPage,
  previewMimeType,
  previewPage,
  type PreviewAsset,
} from "./preview.js";
import { renderTemplateHtml, TEMPLATE_TYPES } from "./templates.js";
import { importAsset, resolveMediaAsset, type MediaAssetFit } from "./media.js";
import { prepareSubtitleFile, subtitleFileName } from "./subtitles.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { cleanOutputs, formatCleanResult, resolveCleanConfig } from "./cleanup.js";
import { resolveBaseUrl, resolveHttpConfig, resolveLocalPageFile, resolveOutputDir, resolveWorkDir, slugify } from "./env.js";
import { discoverDevServer, probeUrl } from "./dev-server.js";
import { formatIssues, preflightPage, type PreflightResult } from "./next-mcp.js";
import {
  getScenePreview,
  pruneScenePreviews,
  registerScenePreview,
  renderScenePreviewPage,
  sceneInlineFilePath,
} from "./scene-preview.js";
import {
  proxySceneRequest,
  proxySceneUpgrade,
  sceneHost,
  sceneIdFromHost,
  sceneProxyOrigin,
  SCENE_PREVIEW_PATH,
} from "./scene-proxy.js";
import { recoverStatusAfterRestart } from "./recovery.js";
import { DiskTaskStore } from "./task-store.js";
import { spawn } from "node:child_process";
import { buildDouyinPublishArgs } from "./publisher.js";
import { writeComplianceManifest } from "./compliance.js";
import {
  loadGenerationJob,
  persistGenerationJob,
  pollGeneration,
  generationJobsDir,
  submitGeneration,
  type GenerationJob,
  type GenerationProviderConfig,
} from "./generator.js";

// 版本号只留一份：从 package.json 读，避免常量与发包版本不同步。
// dist/index.js 在 dist/ 下，../package.json 就是包根，发布后同样成立。
const pkg = createRequire(import.meta.url)("../package.json") as { version: string };
const VERSION = pkg.version;

interface ResolvedTarget {
  url: string;
  cleanup?: () => Promise<void>;
}

/** HTTP 服务实际监听配置（CLI --port/--token 优先于环境变量，供工具拼预览链接） */
let activeHttpServer: { host: string; port: number; token: string } | undefined;

function resolveActiveHttpConfig(): { host: string; port: number; token: string | undefined } {
  if (activeHttpServer) return activeHttpServer;
  const envConfig = resolveHttpConfig();
  return { host: envConfig.host, port: envConfig.port, token: envConfig.token };
}

/** 把「Next.js 路由 / 绝对 URL / 内联 HTML」统一解析成可访问的地址 */
async function resolveTarget(args: {
  page?: string;
  html?: string;
  assetPath?: string;
  assetFit?: MediaAssetFit;
}): Promise<ResolvedTarget> {
  if ([args.html, args.page, args.assetPath].filter(Boolean).length > 1) {
    throw new Error("page、html 和 assetPath 只能三选一。");
  }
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
  if (args.assetPath) {
    const media = await resolveMediaAsset(args.assetPath, args.assetFit);
    const workDir = resolveWorkDir();
    const file = path.join(workDir, `asset-${Date.now()}.html`);
    await fs.writeFile(file, media.html, "utf8");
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
  // 兜底：写成本地文件路径（./a.html、E:\a\a.html）时直接按文件打开，
  // 别拼成 http://localhost:3000/... 渲染出一张 404 空白页还不报错。
  const localFile = resolveLocalPageFile(args.page);
  if (localFile) {
    console.error(
      `[mcp-video] page 是本地文件，已按文件打开：${localFile}\n` +
        `  （下次可以直接写 file:/// 绝对地址，例如 "${localFile}"）`,
    );
    return { url: localFile };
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

/** 编译预检结果压成可读段落：阻断错误、警告、说明各占一块，空的不输出 */
function formatPreflight(result: PreflightResult): string {
  const blocks: string[] = [];
  if (result.blocking.length > 0) {
    blocks.push(`编译错误 ${result.blocking.length} 条：\n${formatIssues(result.blocking).join("\n")}`);
  }
  if (result.warnings.length > 0) {
    blocks.push(`编译警告 ${result.warnings.length} 条（不阻断渲染）：\n${formatIssues(result.warnings, 3).join("\n")}`);
  }
  for (const note of result.notes) blocks.push(note);
  return blocks.join("\n");
}

/** 预检失败时给 agent 的下一步：先改代码再出片，别去调渲染参数 */
function preflightFailure(result: PreflightResult, url: string): string {
  return (
    `❌ 页面编译不通过，已提前中止，未启动浏览器、未采集任何帧：${url}\n` +
    `${formatPreflight(result)}\n` +
    `请先修掉上面的编译错误（或让 dev server 的报错消失）再重试；` +
    `确实要绕过预检可以设置 VIDEO_MCP_SKIP_PREFLIGHT=1。`
  );
}

/* ------------------------------ 渲染任务队列 ------------------------------ */

type JobStatus = "queued" | "running" | "done" | "cancelled" | "error" | "interrupted";

interface RenderJob {
  id: string;
  status: JobStatus;
  workDir?: string;
  tool?: "render_video" | "render_storyboard";
  /** 原始 MCP 参数；用于资产版本复刻与审计 */
  params?: Record<string, unknown>;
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

function idempotencyDir(): string {
  return path.join(resolveWorkDir(), "idempotency");
}

async function persistIdempotency(identity: { hash: string; fingerprint: string }, jobId: string): Promise<void> {
  try {
    await fs.mkdir(idempotencyDir(), { recursive: true });
    await fs.writeFile(
      path.join(idempotencyDir(), `${identity.hash}.json`),
      JSON.stringify({ hash: identity.hash, fingerprint: identity.fingerprint, jobId }, null, 2),
      "utf8",
    );
  } catch (err) {
    // 落盘失败不阻断首次渲染，但必须留痕：否则幂等承诺静默失效，排查无门
    console.error(`[mcp-video] 幂等键落盘失败（jobId=${jobId}）：${errorMessage(err)}`);
  }
}

async function findIdempotentJob(
  identity: { hash: string; fingerprint: string },
): Promise<RenderJob | { fingerprintMismatch: true } | undefined> {
  try {
    const raw = await fs.readFile(path.join(idempotencyDir(), `${identity.hash}.json`), "utf8");
    const data = JSON.parse(raw) as { hash?: string; fingerprint?: string; jobId?: string };
    if (data.hash !== identity.hash || data.jobId === undefined) return undefined;
    if (data.fingerprint !== identity.fingerprint) return { fingerprintMismatch: true };
    return jobs.get(data.jobId) ?? (await loadJobFromDisk(data.jobId));
  } catch {
    return undefined;
  }
}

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
    interrupted: "⚠️ 服务中断",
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
  if (job.status === "interrupted") {
    lines.push(job.error ?? "任务在服务重启后中断，可用 resume_render恢复。");
  }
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
    tracks?: {
      path: string;
      atSec: number;
      volume?: number;
      fadeInSec?: number;
      fadeOutSec?: number;
    }[];
    bgmPath?: string;
    bgmVolume?: number;
    bgmDuck?: boolean;
    fadeIn?: number;
    fadeOut?: number;
    loudnorm?: number | false;
  };
  transparent?: boolean;
  complianceLabel?: string;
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
        complianceLabel: o.complianceLabel,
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
  if (audioPath || bgmPath || (o.audio.tracks?.length ?? 0) > 0) {
    await muxAudio({
      videoPath: concatPath,
      audioPath,
      bgmPath,
      tracks: o.audio.tracks,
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
    tool: job.tool,
    params: job.params,
    url: job.url,
    outputPath: job.outputPath,
    outputPaths: job.outputPaths,
    createdAt: job.createdAt,
    progress: job.progress,
    frames: job.frames,
    sizeBytes: job.sizeBytes,
    elapsedSec: job.elapsedSec,
    error: job.error,
    audioPath: job.audioPath,
    workDir: job.workDir,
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
    tool: data.tool === "render_video" || data.tool === "render_storyboard"
      ? data.tool
      : undefined,
    params: data.params && typeof data.params === "object"
      ? data.params as Record<string, unknown>
      : undefined,
    url: typeof data.url === "string" ? data.url : "",
    outputPath: typeof data.outputPath === "string" ? data.outputPath : "",
    outputPaths: Array.isArray(data.outputPaths)
      ? data.outputPaths.filter((item): item is string => typeof item === "string")
      : undefined,
    createdAt: typeof data.createdAt === "number" ? data.createdAt : Date.now(),
    progress: (data.progress as { done: number; total: number }) ?? { done: 0, total: 0 },
    frames: typeof data.frames === "number" ? data.frames : undefined,
    sizeBytes: typeof data.sizeBytes === "number" ? data.sizeBytes : undefined,
    elapsedSec: typeof data.elapsedSec === "number" ? data.elapsedSec : undefined,
    error: typeof data.error === "string" ? data.error : undefined,
    audioPath: typeof data.audioPath === "string" ? data.audioPath : undefined,
    workDir: typeof data.workDir === "string" ? data.workDir : undefined,
    done: Promise.resolve(),
  };

  // 进程重启后遗留的"排队中/渲染中"都算中断：看产物在不在决定成败
  if (job.status === "running" || job.status === "queued") {
    const finished =
      job.outputPath !== "" &&
      (await fs.stat(job.outputPath).then((s) => s.size > 0).catch(() => false));
    job.status = recoverStatusAfterRestart(job.status, finished);
    job.error = job.status === "interrupted"
      ? "任务随服务进程中断，可用 resume_render 从原参数恢复。"
      : undefined;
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
  try {
    const entries = await fs.readdir(idempotencyDir());
    await Promise.all(
      entries
        .filter((name) => name.endsWith(".json"))
        .map(async (name) => {
          const full = path.join(idempotencyDir(), name);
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

interface CliArgs {  [key: string]: string | boolean;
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
    console.error(
      "❌ 缺少 --page（Next.js 路由如 /render/demo、完整 URL，或本地文件的 file:/// 绝对地址）\n" +
        "   提示：直接写本地路径（./scene.html、E:\\a\\scene.html）会被当成路由拼到 BASE_URL 后面，渲染出 404 空白页。",
    );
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
  // 与 MCP 工具同一条兜底：写成本地文件路径就直接按文件打开，别拼成路由出 404 空白页
  const cliLocalFile = /^https?:\/\//i.test(page) || page.startsWith("file:")
    ? undefined
    : resolveLocalPageFile(page);
  if (cliLocalFile) {
    console.error(
      `[mcp-video] --page 是本地文件，已按文件打开：${cliLocalFile}\n` +
        `  （下次可以直接写 file:/// 绝对地址）`,
    );
  }
  const url = /^https?:\/\//i.test(page) || page.startsWith("file:")
    ? page
    : (cliLocalFile ?? `${base}${page.startsWith("/") ? page : `/${page}`}`);

  if (command === "still") {
    const target = path.join(outputDir, `${slugify(name)}-${Date.now()}.png`);
    const stillPreflight = await preflightPage(url);
    if (stillPreflight.blocking.length > 0) {
      console.error(preflightFailure(stillPreflight, url));
      return 1;
    }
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
  const transparentFormatArg = asString("transparent-format") as TransparentFormat | undefined;
  if (
    transparentFormatArg &&
    !TRANSPARENT_FORMATS.includes(transparentFormatArg)
  ) {
    console.error(`❌ --transparent-format 只支持 webm 或 hevc（收到 ${transparentFormatArg}）`);
    return 2;
  }
  const transparentFormat = resolveTransparentFormat(transparentFormatArg);
  if (transparent && transparentFormat === "hevc") {
    console.error(
      "❌ 当前 FFmpeg 环境不支持可靠的 HEVC Alpha 编码；已拒绝交付普通 HEVC 伪透明片。请使用透明默认格式 webm。",
    );
    return 3;
  }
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
  const cliEstimateItems = cliSizes.map((sizeTarget) =>
    estimateRender({
      width: sizeTarget.width,
      height: sizeTarget.height,
      durationSec,
      fps,
      keepFrames: Boolean(flags["keep-frames"]),
      transparent,
    }),
  );
  const cliEstimate = {
    frames: cliEstimateItems.reduce((sum, item) => sum + item.frames, 0),
    estimatedOutputBytes: cliEstimateItems.reduce((sum, item) => sum + item.estimatedOutputBytes, 0),
    estimatedFrameBytes: cliEstimateItems.reduce((sum, item) => sum + item.estimatedFrameBytes, 0),
    estimatedTempBytes: cliEstimateItems.reduce((sum, item) => sum + item.estimatedTempBytes, 0),
    estimatedDiskBytes: cliEstimateItems.reduce((sum, item) => sum + item.estimatedDiskBytes, 0),
    estimatedSeconds: cliEstimateItems.reduce((sum, item) => sum + item.estimatedSeconds, 0),
  };
  if (flags["dry-run"]) {
    console.log(JSON.stringify({ ok: true, dryRun: true, ...cliEstimate }, null, 2));
    return 0;
  }
  const cliBudget = resolveBudget();
  const cliBudgetBytes = asNumber("budget-bytes") ?? cliBudget.maxBytes;
  const cliBudgetSeconds = asNumber("budget-seconds") ?? cliBudget.maxSeconds;
  if (cliBudgetBytes > 0 && cliEstimate.estimatedDiskBytes > cliBudgetBytes) {
    console.error(
      `❌ 渲染预算不足：预计磁盘占用 ${formatMB(cliEstimate.estimatedDiskBytes)}，上限 ${formatMB(cliBudgetBytes)}。`,
    );
    return 2;
  }
  if (cliBudgetSeconds > 0 && cliEstimate.estimatedSeconds > cliBudgetSeconds) {
    console.error(
      `❌ 渲染预算不足：预计耗时 ${cliEstimate.estimatedSeconds}s，上限 ${cliBudgetSeconds}s。`,
    );
    return 2;
  }
  const ext = transparent ? "webm" : "mp4";
  // 编译预检（放在预算检查之后、建目录之前）：编译不过就一个帧都不采
  {
    const cliPreflight = await preflightPage(url);
    if (cliPreflight.blocking.length > 0) {
      console.error(preflightFailure(cliPreflight, url));
      return 1;
    }
    for (const note of cliPreflight.notes) console.error(`[mcp-video] 预检：${note}`);
  }
  const outputPaths = cliSizes.map((s) =>
    path.join(outputDir, `${slugify(name)}${s.tag ? `-${s.tag}` : ""}-${stamp}.${ext}`),
  );
  const framesDir = path.join(resolveWorkDir(), `cli-${stamp}`);
  const subtitleDir = path.join(resolveWorkDir(), `subs-cli-${stamp}`);
  const shardDir = path.join(resolveWorkDir(), `shard-cli-${stamp}`);
  const startedAt = Date.now();

  const subtitlesArg = asString("subtitles");
  const cliFrameSync = resolveFrameSync(asString("frame-sync"));
  const cliWorkers = Math.round(asNumber("workers") ?? 1);
  const cliKeepFrames = Boolean(flags["keep-frames"]);
  // 边采边编：单页面且不需要留帧时，帧直接进 ffmpeg stdin（与 MCP 工具同一条路）
  const cliPipeline = cliWorkers <= 1 && !cliKeepFrames;
  // 每片至少 60 帧才值回浏览器启动开销；透明底走 alpha 链，不分片
  const cliAutoShards = planAutoShards({
    totalFrames: Math.round(durationSec * fps),
    logicalCpus: os.cpus().length || 1,
    freeMemBytes: os.freemem(),
    transparent,
    pipeline: cliPipeline,
  });
  const shardCount = transparent
    ? 1
    : Math.min(
        Math.round(asNumber("shards") ?? cliAutoShards),
        Math.max(1, Math.floor(Math.round(durationSec * fps) / 60)),
      );

  let cliTracks: NonNullable<Parameters<typeof renderSharded>[0]["audio"]["tracks"]> = [];
  const audioTracksArg = asString("audio-tracks");
  if (audioTracksArg) {
    try {
      const parsed = JSON.parse(audioTracksArg) as unknown;
      if (!Array.isArray(parsed)) throw new Error("不是数组");
      cliTracks = parsed.map((track, i) => {
        if (!track || typeof track !== "object") throw new Error(`第 ${i + 1} 项不是对象`);
        const value = track as Record<string, unknown>;
        if (typeof value.path !== "string" || value.path.length === 0) {
          throw new Error(`第 ${i + 1} 项缺少 path`);
        }
        if (typeof value.atSec !== "number" || value.atSec < 0) {
          throw new Error(`第 ${i + 1} 项的 atSec 不合法`);
        }
        return {
          path: value.path,
          atSec: value.atSec,
          volume: typeof value.volume === "number" ? value.volume : undefined,
          fadeInSec: typeof value.fadeInSec === "number" ? value.fadeInSec : undefined,
          fadeOutSec: typeof value.fadeOutSec === "number" ? value.fadeOutSec : undefined,
        };
      });
    } catch (err) {
      console.error(`❌ --audio-tracks JSON 不合法：${errorMessage(err)}`);
      return 2;
    }
  }

  const cliAudio: Parameters<typeof renderSharded>[0]["audio"] = {
    audioPath: asString("audio"),
    audioVolume: asNumber("volume"),
    tracks: cliTracks,
    bgmPath: asString("bgm"),
    bgmVolume: asNumber("bgm-volume"),
    bgmDuck: flags["no-duck"] ? false : undefined,
    fadeIn: asNumber("audio-fade-in"),
    fadeOut: asNumber("audio-fade-out"),
    loudnorm: flags["no-loudnorm"] ? false : asNumber("loudnorm"),
  };

  // 页面自己用 Web Audio 合成的音效：和 MCP 工具同一条离线渲染路径。
  // 显式 --audio 仍是主音轨，页面音效降级为 0 秒起播的附加轨道。
  let cliPageAudioPath: string | undefined;
  if (flags["page-audio"]) {
    const pageAudioOut = path.join(resolveWorkDir(), `pageaudio-cli-${stamp}.wav`);
    try {
      const captured = await capturePageAudio({
        url,
        width,
        height,
        durationSec,
        fps,
        startOffsetSec: asNumber("start-offset"),
        waitSelector,
        outPath: pageAudioOut,
      });
      cliPageAudioPath = captured.path;
      console.error(`[mcp-video] 页面音效 ${captured.durationSec.toFixed(3)}s → ${captured.path}`);
    } catch (err) {
      console.error(`❌ 页面音效抓取失败：${errorMessage(err)}`);
      return 3;
    }
  }
  if (cliPageAudioPath) {
    if (cliAudio.audioPath) {
      cliTracks = [
        ...cliTracks,
        { path: cliPageAudioPath, atSec: 0, volume: asNumber("page-audio-volume") ?? 1 },
      ];
      cliAudio.tracks = cliTracks;
    } else {
      cliAudio.audioPath = cliPageAudioPath;
    }
  }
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

      const cliEncode = {
        crf: asNumber("crf"),
        transparent,
        audioPath: cliAudio.audioPath,
        audioVolume: cliAudio.audioVolume,
        bgmPath: cliAudio.bgmPath,
        bgmVolume: cliAudio.bgmVolume,
        audioFadeIn: cliAudio.fadeIn,
        audioFadeOut: cliAudio.fadeOut,
        tracks: cliTracks,
        bgmDuck: cliAudio.bgmDuck,
        loudnorm: cliAudio.loudnorm,
        audioDurationSec: durationSec,
        complianceLabel: asString("compliance-label"),
        subtitleFile: sizeSubtitle,
      };
      const cliCapture = {
        url,
        width: w,
        height: h,
        durationSec,
        fps,
        framesDir: framesDirForSize,
        waitSelector,
        workers: cliWorkers,
        transparent,
        frameSync: cliFrameSync,
        onProgress: cliProgress,
      };

      let result: { frames: number; ext: "jpg" | "png" };
      // 已经由渲染阶段直接产出成片的分支（分片 / 边采边编）不需要再单独编码一次
      let encoded = false;
      if (shardCount > 1 && !cliKeepFrames) {
        // 分片并行：每片一个浏览器 + 一个 ffmpeg 管道，最后无损拼接再混音
        result = await renderSharded({
          plan: planShards(Math.round(durationSec * fps), shardCount),
          capture: { ...cliCapture, workers: 1 },
          outputPath: outPath,
          shardDir: `${shardDir}${suffix}`,
          crf: asNumber("crf"),
          complianceLabel: asString("compliance-label"),
          durationSec,
          subtitle: subtitlesArg
            ? { filePath: subtitlesArg, font: asString("subtitle-font"), outDir: subtitleDir, width: w, height: h }
            : undefined,
          audio: cliAudio,
        });
        encoded = true;
      } else if (cliPipeline) {
        // 边采边编：和 MCP 工具同一条路，帧不落盘直接进 ffmpeg
        result = await captureAndEncode({ ...cliCapture, ...cliEncode, outputPath: outPath });
        encoded = true;
      } else {
        result = await captureFrames(cliCapture).catch(async (err) => {
          if (!cliKeepFrames) {
            await fs.rm(framesDirForSize, { recursive: true, force: true }).catch(() => undefined);
          }
          throw err;
        });
      }

      if (!encoded) {
        await encodeFrames({
          framesDir: framesDirForSize,
          ext: result.ext,
          fps,
          outputPath: outPath,
          ...cliEncode,
        });
      }

      if (!flags["keep-frames"]) {
        await fs.rm(framesDirForSize, { recursive: true, force: true }).catch(() => undefined);
      }
      const info = await probeVideo(outPath);
      const complianceLabel = asString("compliance-label");
      if (complianceLabel) {
        await writeComplianceManifest(outPath, {
          aiGenerated: true,
          labelText: complianceLabel,
        }, { tool: "cli-render", fps, durationSec });
      }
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
    if (cliPageAudioPath && !flags["keep-frames"]) {
      await fs.rm(cliPageAudioPath, { force: true }).catch(() => undefined);
    }
  }
}

/* -------------------------------- MCP 服务 -------------------------------- */

const taskStore = new DiskTaskStore(path.join(resolveWorkDir(), "mcp-tasks"));
const taskMessageQueue = new InMemoryTaskMessageQueue();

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

/**
 * 构建一个独立的 MCP server 实例。
 *
 * 必须是工厂而不是单例：SDK 的 `Server` 只允许初始化一次，而 Streamable HTTP
 * 每个客户端会话都需要自己的 transport。以前全进程共用一个 transport，第二个
 * 客户端 initialize 直接 400「Server already initialized」，客户端重启就得重启服务。
 * 现在 stdio 用一个实例，HTTP 每个会话各建一个。
 */
function createMcpServer(): McpServer {
  const server = new McpServer(
  { name: "mcp-video", version: VERSION },
  {
    instructions: [
      "把 Next.js 页面渲染成 MP4 的服务。出片流程固定为三步：",
      "0. 出片报错、或换到新机器第一次用，先跑 doctor 自检环境（ffmpeg 滤镜/编码器、浏览器、目录可写、页面服务），它会把修复建议一起给出来；",
      "1. check_dev_server 确认页面服务在跑（地址优先取 VIDEO_MCP_BASE_URL，其次读项目里的 .next/dev/lock，next 换过端口也能自动跟上；都没有才用 http://localhost:3000）。它同时会做一次编译预检，编译错误会逐条列出来；",
      "2. render_still 出一帧让用户确认构图；",
      "3. render_video 出片，超时返回 jobId 时用 get_render 轮询，成片在 renders 目录，可用 list_renders 找。",
      "渲染默认单任务串行（并发上限可配），后提交的会排队；不想等了用 cancel_render 取消。",
      "页面参数 page 的三种写法：Next.js 路由（/render/demo，会拼到 BASE_URL 上）、完整 URL（http/https）、本地文件（必须写 file:/// 绝对地址，如 file:///E:/ai/mcp-video/test/bench-scene.html）。",
      "写本地文件路径（./scene.html、test/scene.html、E:\\a\\scene.html）会自动按文件打开，并打一行日志告诉你转成了哪个 file:// 地址；只有落不到真实文件时才会被当成路由拼到 BASE_URL 后面，那时会静默出 404 空白片——成片只有几十 KB、画面全空时先怀疑路径。稳一点就直接写 file:/// 绝对地址，或用 html 传内联 HTML。",
      "页面需暴露 window.__seek(tMs) 并由 t 纯函数推导画面，不要用 setTimeout / Date.now / Math.random 驱动视觉。",
    ].join("\n"),
    capabilities: {
      tasks: { requests: { tools: { call: {} } } },
    },
    taskStore,
    taskMessageQueue,
  },
);

server.experimental.tasks.registerToolTask(
  "render_video_task",
  {
    title: "通过 MCP Tasks 异步渲染短片",
    description:
      "Task 增强版短片渲染入口。返回任务后可用 tasks/get、tasks/result 和 tasks/cancel 查询、取回或取消；状态完成仍保留 render_video 的兼容 jobId。",
    inputSchema: {
      page: z.string().optional(),
      html: z.string().optional(),
      durationSec: z.number().min(0.2).max(180).optional(),
      fps: z.number().int().min(1).max(60).optional(),
      size: z.enum(["vertical", "square", "landscape", "portrait"]).optional(),
      name: z.string().optional(),
      waitSec: z.number().min(1).max(240).optional(),
      idempotencyKey: z.string().min(1).max(200).optional()
        .describe("幂等键：同一键重试复用既有渲染，不重复出片。不填时用 MCP 请求 id。"),
    },
    execution: { taskSupport: "optional" },
  },
  {
    async createTask(args, extra) {
      const task = await extra.taskStore.createTask({
        ttl: extra.taskRequestedTtl,
      });
      await extra.taskStore.updateTaskStatus(task.taskId, "working", "正在渲染");

      // 进程内直接复用渲染核心：不再 spawn 子进程自调用 MCP。
      // 好处：不依赖 cwd 下有 dist/index.js；取消直接转接到渲染的
      // AbortController，浏览器/ffmpeg 真正终止；取消延迟从 250ms 轮询降到事件驱动。
      const controller = new AbortController();
      // SDK 的 tasks/cancel 只把 taskStore 状态改成 cancelled，没有钩子通知
      // handler，所以仍需轮询感知取消（这是 SDK 的边界，不是自调用）。
      const cancelPoll = setInterval(() => {
        void (async () => {
          const current = await extra.taskStore.getTask(task.taskId);
          if (current?.status !== "cancelled") return;
          clearInterval(cancelPoll);
          controller.abort();
        })();
      }, 100);

      void (async () => {
        try {
          const result = await renderVideoCore(args, extra, {
            signal: controller.signal,
            waitForCompletion: true,
          });
          const current = await extra.taskStore.getTask(task.taskId);
          if (!current || current.status === "cancelled") return;
          await extra.taskStore.storeTaskResult(
            task.taskId,
            result.isError ? "failed" : "completed",
            result,
          );
        } catch (err) {
          const current = await extra.taskStore.getTask(task.taskId);
          if (current && current.status !== "cancelled") {
            await extra.taskStore.storeTaskResult(task.taskId, "failed", {
              content: [{
                type: "text",
                text: `❌ MCP Task 渲染失败：${errorMessage(err)}`,
              }],
              isError: true,
            });
          }
        } finally {
          clearInterval(cancelPoll);
        }
      })();

      return { task };
    },
    async getTask(_args, extra) {
      const task = await extra.taskStore.getTask(extra.taskId);
      return task as unknown as GetTaskResult;
    },
    async getTaskResult(_args, extra) {
      const result = await extra.taskStore.getTaskResult(extra.taskId);
      return result as unknown as CallToolResult;
    },
  },
);

server.registerTool(
  "rerender_asset",
  {
    title: "按原参数重新渲染资产",
    description:
      "读取已完成任务的原始参数，通过受控子 MCP 进程提交原来的 render_video 或 render_storyboard 新任务。只复制渲染参数，不复制幂等键或同步等待时长；可覆盖参数并可先 dryRun。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      jobId: z.string().describe("已完成的 render_video 或 render_storyboard 任务 id"),
      overrides: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("覆盖原参数，如 name、durationSec、fps、size、crf 或 budgetSeconds"),
      dryRun: z.boolean().optional().describe("只复刻并估算，不提交新渲染任务"),
      waitSec: z.number().min(1).max(240).optional().describe("新任务同步等待秒数，默认 40"),
      timeoutSec: z.number().min(5).max(600).optional().describe("等子 MCP 回传的最长秒数，默认 300"),
    },
  },
  async (args) => {
    if (!/^[A-Za-z0-9_-]+$/.test(args.jobId)) {
      return toolError(`❌ 任务 id 不合法：${args.jobId}`);
    }
    const original = jobs.get(args.jobId) ?? (await loadJobFromDisk(args.jobId));
    if (!original) return toolError(`❌ 找不到任务 ${args.jobId}`);
    if (original.status !== "done") {
      return toolError(`❌ 任务 ${args.jobId} 当前状态是 ${original.status}，只有已完成任务可复刻`);
    }
    if (!original.tool || !original.params) {
      return toolError(`❌ 任务 ${args.jobId} 缺少原始渲染参数或工具类型，无法复刻`);
    }

    const copied = { ...original.params };
    delete copied.idempotencyKey;
    delete copied.waitSec;
    delete copied.dryRun;
    const recipe = {
      ...copied,
      ...(args.overrides ?? {}),
      dryRun: args.dryRun ?? false,
      waitSec: args.waitSec ?? 40,
      idempotencyKey: `rerender-${args.jobId}-${Date.now().toString(36)}`,
    };

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("dist/index.js")],
      stderr: "inherit",
    });
    const client = new Client({ name: "rerender-asset", version: "0.0.1" }, { capabilities: {} });

    try {
      await client.connect(transport);
      const result = await client.callTool(
        { name: original.tool, arguments: recipe },
        undefined,
        { timeout: (args.timeoutSec ?? 300) * 1000 },
      );
      const resultContent = Array.isArray(result.content)
        ? result.content as Array<{ type?: string; text?: string }>
        : [];
      const firstText =
        resultContent.find((item) => item.type === "text")?.text ??
        "子 MCP 已返回复刻结果。";
      return {
        content: [
          {
            type: "text",
            text:
              `${args.dryRun ? "📊 已复刻并预估" : "♻️ 已提交复刻"}（来源任务 ${args.jobId}）\n` +
              `${firstText}`,
          },
        ],
        structuredContent: {
          sourceJobId: args.jobId,
          tool: original.tool,
          dryRun: args.dryRun ?? false,
          recipe,
          result: result.structuredContent ?? undefined,
        },
        ...(result.isError ? { isError: true } : {}),
      };
    } catch (err) {
      return toolError(`❌ 资产复刻失败：${errorMessage(err)}`);
    } finally {
      await client.close().catch(() => undefined);
    }
  },
);

const generationJobs = new Map<string, GenerationJob>();

server.registerTool(
  "generate_asset",
  {
    title: "提交生成式图片或视频素材",
    description:
      "通过环境变量配置的生成网关提交可灵、即梦或自定义生成任务；API Key 不作为参数传入。提交后可用 get_generation 轮询，完成后返回可导入素材 URL。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      provider: z.enum(["custom", "kling", "jimeng"]).optional().describe("网关显示名，不决定官方端点；实际端点来自环境变量"),
      prompt: z.string().min(1).max(4000).describe("生成提示词"),
      seconds: z.number().min(1).max(30).optional().describe("目标时长（秒），图片任务可省略"),
      aspectRatio: z.enum(["vertical", "square", "landscape"]).optional(),
      negativePrompt: z.string().max(2000).optional(),
      imageUrl: z.string().url().optional().describe("图生图/图生视频参考图公开 URL"),
      waitSec: z.number().min(1).max(240).optional().describe("同步等待秒数，默认 15"),
    },
  },
  async (args) => {
    try {
      const submitted = await submitGeneration(args.provider ?? "custom", {
        prompt: args.prompt,
        seconds: args.seconds,
        aspectRatio: args.aspectRatio,
        negativePrompt: args.negativePrompt,
        imageUrl: args.imageUrl,
      });
      const stamp = Date.now();
      const id = `g${stamp.toString(36)}`;
      const job: GenerationJob = {
        id,
        provider: submitted.config.name,
        status: "queued",
        prompt: args.prompt,
        createdAt: stamp,
        updatedAt: stamp,
        statusUrl: submitted.statusUrl,
        assets: [],
      };
      generationJobs.set(id, job);
      const jobsDir = generationJobsDir(resolveWorkDir());
      await persistGenerationJob(jobsDir, job);

      const deadline = Date.now() + (args.waitSec ?? 15) * 1000;
      while (Date.now() < deadline) {
        if (!submitted.statusUrl) break;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        try {
          const polled = await pollGeneration(submitted.config, submitted.statusUrl);
          job.status = polled.status;
          job.statusUrl = submitted.statusUrl;
          job.assets = polled.assets;
          job.error = polled.error;
          job.rawStatus = polled.rawStatus;
          job.updatedAt = Date.now();
          await persistGenerationJob(jobsDir, job);
          if (job.status === "done" || job.status === "error") break;
        } catch (err) {
          job.status = "running";
          job.error = errorMessage(err);
          job.updatedAt = Date.now();
          await persistGenerationJob(jobsDir, job);
        }
      }

      return {
        content: [{
          type: "text",
          text:
            `${job.status === "done" ? "✅ 已生成" : job.status === "error" ? "❌ 生成失败" : "⏳ 正在生成"}：generationId=${id}\n` +
            `provider=${job.provider} · status=${job.rawStatus ?? job.status}\n` +
            (job.assets.length > 0 ? `素材：\n${job.assets.join("\n")}` : `稍后调用 get_generation 查询。`) +
            (job.error ? `\n${job.error}` : ""),
        }],
        structuredContent: job as unknown as Record<string, unknown>,
        ...(job.status === "error" ? { isError: true } : {}),
      };
    } catch (err) {
      return toolError(`❌ 提交生成任务失败：${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "get_generation",
  {
    title: "查询生成式素材任务",
    description: "按 generationId 查询图片/视频生成状态、素材 URL 和错误信息。",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      generationId: z.string().regex(/^[A-Za-z0-9_-]+$/),
    },
  },
  async ({ generationId }) => {
    const jobsDir = generationJobsDir(resolveWorkDir());
    const job = generationJobs.get(generationId) ??
      (await loadGenerationJob(jobsDir, generationId));
    if (!job) return toolError(`❌ 找不到生成任务 ${generationId}`);
    if (job.statusUrl && (job.status === "queued" || job.status === "running")) {
      try {
        const config: GenerationProviderConfig = {
          name: job.provider as GenerationProviderConfig["name"],
          submitUrl: "",
          statusUrlTemplate: "",
          apiKey: process.env.VIDEO_MCP_GENERATOR_API_KEY,
          authHeader: process.env.VIDEO_MCP_GENERATOR_AUTH_HEADER,
          allowPrivate: process.env.VIDEO_MCP_GENERATOR_ALLOW_PRIVATE === "1",
        };
        const polled = await pollGeneration(config, job.statusUrl);
        job.status = polled.status;
        job.rawStatus = polled.rawStatus;
        job.assets = polled.assets;
        job.error = polled.error;
        job.updatedAt = Date.now();
        generationJobs.set(generationId, job);
        await persistGenerationJob(jobsDir, job);
      } catch (err) {
        job.error = errorMessage(err);
        job.updatedAt = Date.now();
        await persistGenerationJob(jobsDir, job);
      }
    }
    return {
      content: [{
        type: "text",
        text:
          `${job.status === "done" ? "✅ 已完成" : job.status === "error" ? "❌ 失败" : "⏳ 进行中"}：${generationId}\n` +
          `provider=${job.provider} · status=${job.rawStatus ?? job.status}\n` +
          (job.assets.length > 0 ? job.assets.join("\n") : "暂无成品 URL") +
          (job.error ? `\n${job.error}` : ""),
      }],
      structuredContent: job as unknown as Record<string, unknown>,
      ...(job.status === "error" ? { isError: true } : {}),
    };
  },
);

server.registerTool(
  "import_generation",
  {
    title: "导入已完成的生成式素材",
    description:
      "读取已完成的 generationId，将所有成品素材下载到受控素材目录，并为每份文件写入来源 provenance。导入后的 absolute path 可直接用于 render_storyboard.assetPath。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      generationId: z.string().regex(/^[A-Za-z0-9_-]+$/),
      namePrefix: z.string().max(80).optional().describe("导入文件名前缀，默认使用 generationId"),
      maxBytesMb: z.number().min(1).max(500).optional().describe("每份素材大小上限（MB），默认 500"),
      timeoutSec: z.number().min(1).max(300).optional().describe("每份素材下载超时秒数，默认 60"),
    },
  },
  async (args) => {
    const jobsDir = generationJobsDir(resolveWorkDir());
    const job = generationJobs.get(args.generationId) ??
      (await loadGenerationJob(jobsDir, args.generationId));
    if (!job) return toolError(`❌ 找不到生成任务 ${args.generationId}`);
    if (job.status !== "done") {
      return toolError(
        `❌ 生成任务 ${args.generationId} 当前状态是 ${job.status}，只有完成后才能导入素材。`,
      );
    }
    if (job.assets.length === 0) {
      return toolError(`❌ 生成任务 ${args.generationId} 没有成品素材 URL`);
    }

    const outputDir = path.join(resolveOutputDir(), "assets");
    const prefix = (args.namePrefix ?? args.generationId)
      .replace(/[\\/:*?"<>|\s]+/g, "-")
      .replace(/^-|-$/g, "") || args.generationId;
    const imported: Record<string, unknown>[] = [];
    const failures: string[] = [];

    for (let i = 0; i < job.assets.length; i += 1) {
      const sourceUrl = job.assets[i];
      try {
        const result = await importAsset(sourceUrl, {
          outputDir,
          name: `${prefix}-${i + 1}`,
          maxBytes: args.maxBytesMb
            ? Math.round(args.maxBytesMb * 1024 * 1024)
            : undefined,
          timeoutSec: args.timeoutSec,
          allowPrivate: process.env.VIDEO_MCP_GENERATOR_ALLOW_PRIVATE === "1",
        });
        await writeComplianceManifest(result.path, {
          aiGenerated: true,
          labelText: "AI生成内容",
          sourcePlatform: job.provider,
          sourceUrl,
          prompt: job.prompt,
        }, {
          generationId: job.id,
          provider: job.provider,
          kind: result.kind,
        });
        imported.push({
          ...result,
          sourceUrl,
          provenancePath: `${result.path}.provenance.json`,
        });
      } catch (err) {
        failures.push(`${sourceUrl}：${errorMessage(err)}`);
      }
    }

    if (imported.length === 0) {
      return toolError(`❌ 所有生成素材导入失败：\n${failures.join("\n")}`);
    }
    return {
      content: [{
        type: "text",
        text:
          `✅ 已导入 ${imported.length}/${job.assets.length} 个生成素材\n` +
          imported.map((item) => String(item.path)).join("\n") +
          (failures.length > 0 ? `\n⚠️ 部分失败：\n${failures.join("\n")}` : ""),
      }],
      structuredContent: {
        generationId: job.id,
        provider: job.provider,
        imported,
        failures,
      },
      ...(failures.length > 0 ? { isError: false } : {}),
    };
  },
);

server.registerTool(
  "check_dev_server",
  {
    title: "检查 Next.js 服务是否可渲染",
    description:
      "渲染前先确认 Next.js 服务在跑，并顺手做一次编译预检。地址优先取 VIDEO_MCP_BASE_URL，其次读项目里的 .next/dev/lock（next 换过端口也能跟上），最后才用 http://localhost:3000。编译错误会逐条列出来。",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      page: z.string().optional().describe("要检查的路由或完整 URL，默认根路由 /（本地文件用 file:/// 绝对地址）"),
    },
  },
  async ({ page }) => {
    const dev = discoverDevServer();
    let target: ResolvedTarget;
    try {
      target = await resolveTarget({ page: page ?? "/" });
    } catch (err) {
      return toolError(`❌ 参数不合法：${errorMessage(err)}`);
    }

    const where =
      dev.source === "lock" && dev.lock
        ? `（地址来自 ${dev.lock.lockPath}，pid ${dev.lock.pid}）`
        : dev.source === "env"
          ? "（地址来自 VIDEO_MCP_BASE_URL）"
          : "（默认地址，未发现存活的 dev lock）";

    try {
      const probed = await probeUrl(target.url, 5_000);
      if (!probed.ok) {
        await target.cleanup?.();
        return toolError(
          `⚠️ 服务有响应但状态异常：${target.url}（HTTP ${probed.status ?? "?"}，${probed.ms}ms）${where}\n` +
            `请确认路由存在，或换一个 page 参数。`,
        );
      }

      const preflight = await preflightPage(target.url);
      const preflightText = formatPreflight(preflight);
      const header = preflight.blocking.length > 0
        ? `❌ 编译不通过：${target.url}（HTTP ${probed.status}，${probed.ms}ms）${where}`
        : `✅ 可渲染：${target.url}（HTTP ${probed.status}，${probed.ms}ms）${where}`;
      const tail = preflight.blocking.length > 0
        ? "先修编译错误，再调 render_video；绕过预检可用 VIDEO_MCP_SKIP_PREFLIGHT=1。"
        : "可以调用 render_video 出片了。";

      return {
        content: [{ type: "text", text: [header, preflightText, tail].filter(Boolean).join("\n") }],
        ...(preflight.blocking.length > 0 ? { isError: true as const } : {}),
        structuredContent: {
          url: target.url,
          status: probed.status,
          ms: probed.ms,
          baseUrlSource: dev.source,
          appDir: dev.appDir,
          devServerPid: dev.lock?.pid,
          preflight: {
            status: preflight.status,
            route: preflight.route,
            blocking: preflight.blocking.length,
            warnings: preflight.warnings.length,
          },
          ...(dev.note ? { note: dev.note } : {}),
        },
      };
    } catch (err) {
      const base = resolveBaseUrl();
      return toolError(
        `❌ 连不上 ${target.url}：${errorMessage(err)}${where}\n` +
          `请在项目根目录执行 \`npm run dev\`（或 \`npm run build && npm start\`）后重试。` +
          `\n当前解析出的地址是 ${base}（可用 VIDEO_MCP_BASE_URL 覆盖）。` +
          (dev.note ? `\n${dev.note}` : ""),
      );
    } finally {
      await target.cleanup?.();
    }
  },
);

server.registerTool(
  "preview_scene",
  {
    title: "导出前预览源页面（Web 预览）",
    description:
      "正式渲染前先把 Next.js 页面 / 任意 URL / 内联 HTML 挂到本地 Web 预览页，按目标画幅框住画面，可拖时间轴调用页面 window.__seek(tMs) 逐帧定位。只查看画面，不采集帧、不编码、不产生成片；确认满意后再调 render_video / render_storyboard 出片。预览会话约 30 分钟过期，落地的临时 HTML 会自动清理。",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      page: z
        .string()
        .optional()
        .describe(
          "页面地址：Next.js 路由（如 /render/demo，拼到 BASE_URL）、完整 URL（http/https）、本地文件（file:/// 绝对地址或能落到真实文件的路径）。与 html 二选一。",
        ),
      html: z.string().optional().describe("内联 HTML 源码，适合快速试画面，不用改项目代码。"),
      size: z
        .enum(["vertical", "square", "landscape", "portrait"])
        .optional()
        .describe("尺寸预设：vertical=1080x1920、square=1080x1080、landscape=1920x1080、portrait=1080x1350。默认 vertical。"),
      width: z.number().int().min(64).max(4096).optional().describe("自定义宽度，需与 height 同时给"),
      height: z.number().int().min(64).max(4096).optional().describe("自定义高度，需与 width 同时给"),
      durationSec: z.number().min(0.2).max(180).optional().describe("预览时长（秒），默认 6，仅用于时间轴刻度"),
      fps: z.number().int().min(1).max(60).optional().describe("帧率，默认 30，仅用于时间轴步进"),
      startOffsetSec: z.number().min(0).max(3600).optional().describe("预览起始秒数，默认 0，打开后先定位到该时刻"),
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
    const durationSec = args.durationSec ?? 6;
    const fps = args.fps ?? 30;
    const startOffsetSec = args.startOffsetSec ?? 0;
    const servedInline = /^file:/i.test(target.url);

    const scene = registerScenePreview({
      targetUrl: target.url,
      servedInline,
      width,
      height,
      durationSec,
      fps,
      startOffsetSec,
      cleanup: target.cleanup,
    });

    const httpConfig = resolveActiveHttpConfig();
    let previewUrl: string | undefined;
    if (httpConfig.token) {
      previewUrl =
        `http://${httpConfig.host}:${httpConfig.port}/scene/${scene.id}` +
        `?token=${encodeURIComponent(httpConfig.token)}`;
    }

    const sourceLabel = args.html
      ? "内联 HTML"
      : servedInline
        ? "本地文件"
        : target.url;

    const lines = [
      `👁️ 场景预览已就绪（不采集帧、不编码）`,
      `预览 id：${scene.id}`,
      `画幅：${width}×${height} · 时长 ${durationSec}s · ${fps}fps`,
      `来源：${sourceLabel}`,
    ];
    if (previewUrl) {
      lines.push(`预览链接：${previewUrl}`);
    } else {
      lines.push("⚠️ 当前未以 --http 模式启动（缺少 VIDEO_MCP_HTTP_TOKEN），预览链接不可直接打开；用 --http 启动服务后再查看。");
    }
    const proxied = Boolean(!servedInline && sceneProxyOrigin(target.url));
    if (proxied) {
      lines.push(
        "外部站点经同源代理加载：预览壳在场景子域名上（<id>.scene.localhost），页面路径与原站一致，因此能直接调用 window.__seek(tMs)，拖时间轴即可逐帧定位。",
      );
    }
    lines.push("确认画面满意后，再调 render_video / render_storyboard 正式出片。");

    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: {
        previewId: scene.id,
        url: previewUrl,
        width,
        height,
        durationSec,
        fps,
        startOffsetSec,
        sourceUrl: target.url,
        servedInline,
        proxied,
      },
    };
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
        .describe(
          "页面地址，三选一写法：Next.js 路由（如 /render/demo，拼到 BASE_URL）、完整 URL（http/https）、本地文件（建议 file:/// 绝对地址，如 file:///E:/ai/mcp-video/test/bench-scene.html；写 ./a.html 或 E:/a/a.html 也能落到真实文件时自动按文件打开）。都落不到时会当成路由，渲染出 404 空白页。与 html 二选一。",
        ),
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
      transparentFormat: z
        .enum(TRANSPARENT_FORMATS)
        .optional()
        .describe(
          "透明底格式：webm（默认，VP9 alpha）或 hevc（HEVC alpha MP4/MOV）。当前本地 ffmpeg 编码器若不支持 HEVC alpha 会明确报错，不会交付普通 HEVC 伪透明片。",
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
      audioTracks: z
        .array(
          z.object({
            path: z.string().describe("音频绝对路径"),
            atSec: z.number().min(0).max(3600).describe("从片头第几秒开始播放"),
            volume: z.number().min(0).max(4).optional().describe("该轨线性增益，默认 1"),
            fadeInSec: z.number().min(0).max(10).optional().describe("该轨淡入秒数，默认 0"),
            fadeOutSec: z.number().min(0).max(10).optional().describe("该轨淡出秒数，默认 0"),
          }),
        )
        .max(16)
        .optional()
        .describe("附加音轨；可用于音效、卡点旁白或分段提示，按 atSec 精确定位"),
      pageAudio: z
        .boolean()
        .optional()
        .describe(
          "导出页面里由 Web Audio「代码合成」的音效（不是页面播的 mp3 文件）：开拍前把页面的 AudioContext 换成同长度的离线上下文，拍完一次性离线渲染成一条音轨，采样级对齐、没有录制漂移。没给 audioPath 时它作主音轨；给了 audioPath 时它作为从 0 秒起播的附加音轨参与混音。不填 durationSec 且页面声明了 window.__meta.durationSec 时按页面时长出片。",
        ),
      pageAudioVolume: z
        .number()
        .min(0)
        .max(4)
        .optional()
        .describe("页面音效的线性增益，默认 1（同时给了 audioPath/audioTracks 时才作为独立轨道生效）"),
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
      compliance: z
        .object({
          aiGenerated: z.boolean().describe("是否为 AI/合成素材"),
          labelText: z.string().max(80).optional().describe("画面角落标识文字，如「AI生成内容」"),
          sourcePlatform: z.string().optional().describe("素材来源平台"),
          sourceUrl: z.string().url().optional().describe("素材来源或任务 URL"),
          model: z.string().optional().describe("生成模型或版本"),
          license: z.string().optional().describe("授权或许可说明"),
          prompt: z.string().optional().describe("生成提示词摘要"),
        })
        .optional()
        .describe("合规来源、生成标识和水印元数据"),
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
          "分片进程数。默认自动：片长 ≥8 秒、逻辑核 ≥4、内存充足时取 2（更长的片在大核机上取 3），其余情况 1；给 1 可强制单进程。每片各起一个浏览器 + 一个 ffmpeg，出的分段无损拼接",
        ),
      frameSync: z
        .enum(["single", "double"])
        .optional()
        .describe(
          "每帧定位后等几帧 rAF 再截图，默认 single（1 帧，实测与 2 帧画面逐帧一致且更快）；页面在 rAF 里还做异步更新、出片停在旧画面时改 double",
        ),
      keepFrames: z.boolean().optional().describe("是否保留中间帧，默认 false"),
      dryRun: z.boolean().optional().describe("只估算帧数、磁盘占用和耗时，不创建任务或渲染"),
      budgetBytes: z.number().int().min(0).optional().describe("本次允许的估算磁盘占用上限（字节），0 表示不限；可用环境变量 VIDEO_MCP_BUDGET_BYTES 兜底"),
      budgetSeconds: z.number().min(0).optional().describe("本次允许的估算渲染秒数上限，0 表示不限；可用环境变量 VIDEO_MCP_BUDGET_SECONDS 兜底"),
      idempotencyKey: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("幂等键：同一键和同一参数重试时复用原任务，不重复渲染。未提供时使用 MCP 请求 id。"),
      waitSec: z
        .number()
        .min(1)
        .max(240)
        .optional()
        .describe("同步等待上限（秒），默认 40。超时则先返回任务 id，避免客户端超时。"),
    },
  },
  (args, extra) => renderVideoCore(args, extra),
);

/** 渲染核心：供 render_video 工具与 render_video_task 进程内复用。
 *  opts.signal 由调用方（MCP Task）持有，abort 时终止浏览器与 ffmpeg。 */
async function renderVideoCore(
  // 这两个参数由 registerTool 按 inputSchema 推导后透传；此处按原样接收，
  // 保持与内联 handler 完全一致的入参（项目 lint 已对第三方封装放宽 any）。
  args: any,
  extra: any,
  opts: { signal?: AbortSignal; waitForCompletion?: boolean } = {},
): Promise<CallToolResult> {
    const identity = idempotencyIdentity("render_video", args, extra);
    if (identity) {
      const existing = await findIdempotentJob(identity);
      if (existing && "fingerprintMismatch" in existing) {
        return toolError("❌ 幂等键已用于另一组 render_video 参数，请换一个 idempotencyKey。");
      }
      if (existing) {
        rememberJob(existing);
        await Promise.race([
          existing.done,
          new Promise((resolve) => setTimeout(resolve, (args.waitSec ?? 40) * 1000)),
        ]);
        return {
          content: [
            {
              type: "text",
              text: `♻️ 幂等重试复用既有任务 ${existing.id}\n${jobSummary(existing)}`,
            },
          ],
          ...(existing.status === "error" || existing.status === "cancelled" ? { isError: true } : {}),
        };
      }
    }

    if (args.transparent && resolveTransparentFormat(args.transparentFormat) === "hevc") {
      return toolError(
        "❌ 当前 FFmpeg 环境不支持可靠的 HEVC Alpha 编码：libx265 会丢弃 alpha layer，hevc_videotoolbox 通常也不提供可复现的两轨 QuickTime alpha mux。\n" +
        "已拒绝交付普通 HEVC MP4。请保持 transparentFormat=webm（默认，VP9 alpha），或提供专用 Apple HEVC Alpha 编码环境。",
      );
    }

    let target: ResolvedTarget;
    try {
      target = await resolveTarget(args);
    } catch (err) {
      return toolError(`❌ 参数不合法：${errorMessage(err)}`);
    }
    const { width, height } = resolveViewport(args.size, args.width, args.height);
    const fps = args.fps ?? 30;
    // 编译预检：放在最前面（dryRun 除外，预估不该摸网络）。
    // 作用是把「编译报错」从「采了半截帧才发现」提前成「一行错误 + 一个都不采」。
    // 本地文件、旧版 Next、未开 experimental.mcpServer 都会自动跳过，不卡正常出片。
    if (!args.dryRun) {
      const preflight = await preflightPage(target.url);
      if (preflight.blocking.length > 0) {
        await target.cleanup?.();
        return toolError(preflightFailure(preflight, target.url));
      }
      for (const note of preflight.notes) console.error(`[mcp-video] 预检：${note}`);
    }
    // 片长来源优先级：显式 durationSec > 音轨真实时长 > 默认 6 秒。    // 配音/口播片子片长几乎总该等于音轨，让调用方少写一次对不齐的数字。
    let durationSec = args.durationSec;
    let durationFrom: "explicit" | "audio" | "page" | "default" = "explicit";
    if (durationSec === undefined) {
      if (args.audioPath) {
        try {
          const probed = await probeMediaDuration(args.audioPath);
          durationSec = Math.min(180, probed);
          durationFrom = "audio";
        } catch (err) {
          return toolError(`❌ 按音轨时长定片长失败：${errorMessage(err)}`);
        }
      } else if (args.pageAudio) {
        // 页面音效要覆盖整条时间轴，片长得先定。页面自己声明了时长就信它
        // （__meta.durationSec / __durationSec），没声明就退回默认 6 秒。
        const probed = await probePageDuration({
          url: target.url,
          width,
          height,
          waitSelector: args.waitSelector,
          hideSelectors: args.hideSelectors,
        }).catch(() => undefined);
        durationSec = Math.min(180, probed ?? 6);
        durationFrom = probed ? "page" : "default";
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
    const estimates = sizeList.map((sizeTarget) =>
      estimateRender({
        width: sizeTarget.width,
        height: sizeTarget.height,
        durationSec,
        fps,
        copies: 1,
        keepFrames: args.keepFrames,
        transparent: args.transparent,
      }),
    );
    const estimate = {
      frames: estimates.reduce((sum, item) => sum + item.frames, 0),
      estimatedOutputBytes: estimates.reduce((sum, item) => sum + item.estimatedOutputBytes, 0),
      estimatedFrameBytes: estimates.reduce((sum, item) => sum + item.estimatedFrameBytes, 0),
      estimatedTempBytes: estimates.reduce((sum, item) => sum + item.estimatedTempBytes, 0),
      estimatedDiskBytes: estimates.reduce((sum, item) => sum + item.estimatedDiskBytes, 0),
      estimatedSeconds: estimates.reduce((sum, item) => sum + item.estimatedSeconds, 0),
    };
    const envBudget = resolveBudget();
    const budgetBytes = args.budgetBytes ?? envBudget.maxBytes;
    const budgetSeconds = args.budgetSeconds ?? envBudget.maxSeconds;
    if (args.dryRun) {
      return {
        content: [{
          type: "text",
          text:
            `📊 渲染预估（未创建任务）\n` +
            `帧数：${estimate.frames} · 份数：${sizeList.length}\n` +
            `预计成片：${formatMB(estimate.estimatedOutputBytes)} · 帧缓存：${formatMB(estimate.estimatedFrameBytes)} · 临时磁盘：${formatMB(estimate.estimatedTempBytes)}\n` +
            `预计总磁盘：${formatMB(estimate.estimatedDiskBytes)} · 预计耗时：${estimate.estimatedSeconds}s`,
        }],
        structuredContent: {
          dryRun: true,
          ...estimate,
          budgetBytes,
          budgetSeconds,
        },
      };
    }
    if (budgetBytes > 0 && estimate.estimatedDiskBytes > budgetBytes) {
      return toolError(
        `❌ 渲染预算不足：预计磁盘占用 ${formatMB(estimate.estimatedDiskBytes)}，上限 ${formatMB(budgetBytes)}。`,
      );
    }
    if (budgetSeconds > 0 && estimate.estimatedSeconds > budgetSeconds) {
      return toolError(
        `❌ 渲染预算不足：预计耗时 ${estimate.estimatedSeconds}s，上限 ${budgetSeconds}s。`,
      );
    }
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
    // MCP Task 取消联动：外部 signal abort 时，转接到本渲染的 controller，
    // 让浏览器关闭、ffmpeg 终止、帧序列清理都能真正发生（进程内调用的关键）。
    const detachAbort = forwardAbort(opts.signal, controller);
    const job: RenderJob = {
      id,
      status: "queued",
      workDir: framesDir,
      tool: "render_video",
      params: args,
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
      // 页面音效落在这条 WAV 上，成功/失败都要能清掉
      let pageAudioPath: string | undefined;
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
        // 自动分片：默认按机器与片长挑（本机实测 8 秒片 −16%、15 秒片 −24%），
        // 显式给 shards 就以用户为准，给 1 即关闭。
        const autoShards = planAutoShards({
          totalFrames: framesTotal,
          logicalCpus: os.cpus().length || 1,
          freeMemBytes: os.freemem(),
          transparent: args.transparent,
          pipeline: usePipeline,
        });
        // 透明底走 VP9 alpha，分片拼接会打断 alpha 链，固定单进程
        const requestedShards = args.transparent ? 1 : (args.shards ?? autoShards);
        const shardPlan = usePipeline
          ? planShards(
              framesTotal,
              requestedShards > 1 ? Math.min(requestedShards, Math.floor(framesTotal / 60)) : 1,
            )
          : [{ from: 0, to: framesTotal }];
        const useShards = shardPlan.length > 1;
        const sizeCount = sizeList.length;
        let framesDone = 0;

        // 页面音效：只抓一次，所有尺寸/所有分片共用同一条音轨（声音不随视口尺寸变）。
        // 它和画面是同一条时间轴的离线渲染，所以采样级对齐，不需要再做偏移补偿。
        if (args.pageAudio) {
          const pageAudioOut = path.join(resolveWorkDir(), `pageaudio-${id}.wav`);
          try {
            const captured = await capturePageAudio({
              url: target.url,
              width,
              height,
              durationSec,
              fps,
              startOffsetSec: args.startOffsetSec,
              waitSelector: args.waitSelector,
              hideSelectors: args.hideSelectors,
              outPath: pageAudioOut,
              signal: controller.signal,
            });
            pageAudioPath = captured.path;
            console.error(`[mcp-video] ${id} 页面音效 ${captured.durationSec.toFixed(3)}s → ${captured.path}`);
          } catch (err) {
            throw new Error(`页面音效抓取失败：${errorMessage(err)}`, { cause: err });
          }
        }
        // 页面音效与显式音轨共存：显式音轨仍是主音轨，页面音效降级为 0 秒起播的附加轨道
        const effectiveTracks =
          pageAudioPath && args.audioPath
            ? [
                ...(args.audioTracks ?? []),
                { path: pageAudioPath, atSec: 0, volume: args.pageAudioVolume ?? 1 },
              ]
            : args.audioTracks;
        const effectiveAudioPath = args.audioPath ?? pageAudioPath;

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
            frameSync: args.frameSync,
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
            complianceLabel: args.compliance?.labelText,
            transparent: args.transparent,
            audioPath: effectiveAudioPath,
            audioVolume: args.audioVolume,
            bgmPath: args.bgmPath,
            bgmVolume: args.bgmVolume,
            bgmDuck: args.duckBgm,
            audioFadeIn: args.audioFadeIn,
            audioFadeOut: args.audioFadeOut,
            loudnorm: args.loudnorm,
            audioDurationSec: durationSec,
            subtitleFile: sizeSubtitle,
            tracks: effectiveTracks,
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
              complianceLabel: args.compliance?.labelText,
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
                audioPath: effectiveAudioPath,
                audioVolume: args.audioVolume,
                tracks: effectiveTracks,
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

        const infos = await Promise.all(outputPaths.map((p) => probeVideo(p)));        if (args.compliance) {
          const compliance = args.compliance;
          await Promise.all(
            outputPaths.map((p) =>
              writeComplianceManifest(p, compliance, {
                jobId: id,
                tool: "render_video",
                fps,
                durationSec,
                sizeTargets: sizeList,
              }),
            ),
          );
        }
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
        // 字幕中间文件、分片分段、页面音效 WAV 跟着帧一起收掉
        await fs.rm(subtitleDir, { recursive: true, force: true }).catch(() => undefined);
        await fs.rm(shardDir, { recursive: true, force: true }).catch(() => undefined);
        if (!args.keepFrames && pageAudioPath) {
          await fs.rm(pageAudioPath, { force: true }).catch(() => undefined);
        }
        await target.cleanup?.();
        detachAbort();
        await persistJob(job);
      }
    })();

    rememberJob(job);
    if (identity) await persistIdempotency(identity, job.id);

    const waitMs = (args.waitSec ?? 40) * 1000;
    await Promise.race([
      job.done,
      // Task 模式全程在后台跑，必须等到真正收尾再回写结果，
      // 否则 waitSec 超时会把「还在渲染」误存成 completed。
      ...(opts.waitForCompletion ? [] : [new Promise((resolve) => setTimeout(resolve, waitMs))]),
    ]);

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
              `参数 ${width}x${height} · ${fps}fps · ${durationSec}s（约 ${Math.round(durationSec * fps)} 帧${durationFrom === "audio" ? "，时长取自音轨" : durationFrom === "page" ? "，时长取自页面声明" : ""}）\n` +
              `稍后调用 get_render（jobId: ${id}）查询结果；不想等了就用 cancel_render 取消。`,
          },
        ],
      };
    }

    const mimeType = args.transparent ? "video/webm" : "video/mp4";
    return {
      _meta: {
        ui: { resourceUri: mcpAppResourceUri(id) },
      },
      content: [
        {
          type: "text",
          text:
            `${jobSummary(job)}\n` +
            `音轨：${args.audioPath ?? (args.bgmPath ? "仅 BGM" : args.pageAudio ? "页面音效（Web Audio 离线渲染）" : "无")} · 字幕：${subtitleFile ? "已烧录" : "无"}` +
            (args.pageAudio && args.audioPath ? " · 另含页面音效轨" : "") +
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
}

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
            page: z.string().optional().describe("该段的路由或完整 URL（本地文件用 file:/// 绝对地址），省略则用全局 page"),
            html: z.string().optional().describe("该段的内联 HTML，省略则用全局 html"),
            assetPath: z.string().optional().describe("本地图片或视频素材绝对路径（jpg/png/webp/gif/mp4/webm/mov/mkv）"),
            assetFit: z.enum(["cover", "contain"]).optional().describe("素材适配方式，默认 cover"),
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
            pageAudio: z
              .boolean()
              .optional()
              .describe("导出该段页面里 Web Audio 合成的音效（需同时给 durationSec）；与 audioPath 互斥，同时给时以 audioPath 为准"),
            waitSelector: z.string().optional(),
            hideSelectors: z.array(z.string()).optional(),
            note: z.string().optional().describe("该段说明，只用于回执，如「开场标题」"),
          }),
        )
        .min(1)
        .max(20)
        .describe("分镜列表，最多 20 段"),
      page: z.string().optional().describe("全局默认页面（路由 / 完整 URL / file:/// 绝对地址），续切时只给这一个"),
      html: z.string().optional().describe("全局默认内联 HTML"),
      assetPath: z.string().optional().describe("全局默认本地图片或视频素材，分段可覆盖"),
      assetFit: z.enum(["cover", "contain"]).optional().describe("全局素材适配方式"),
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
      audioTracks: z
        .array(
          z.object({
            path: z.string(),
            atSec: z.number().min(0).max(3600),
            volume: z.number().min(0).max(4).optional(),
            fadeInSec: z.number().min(0).max(10).optional(),
            fadeOutSec: z.number().min(0).max(10).optional(),
          }),
        )
        .max(16)
        .optional()
        .describe("整片附加音轨，按片内绝对秒定位"),
      audioFadeIn: z.number().min(0).max(10).optional().describe("整片音轨开头淡入秒数，默认 0.3；0 关闭"),
      audioFadeOut: z.number().min(0).max(10).optional().describe("整片音轨结尾淡出秒数，默认 0.5；0 关闭"),
      loudnorm: z
        .union([z.number().min(-30).max(-5), z.literal(false)])
        .optional()
        .describe("整片响度归一化目标 LUFS，默认 -14；false 关闭。只在整片音轨模式生效"),
      compliance: z
        .object({
          aiGenerated: z.boolean(),
          labelText: z.string().max(80).optional(),
          sourcePlatform: z.string().optional(),
          sourceUrl: z.string().url().optional(),
          model: z.string().optional(),
          license: z.string().optional(),
          prompt: z.string().optional(),
        })
        .optional()
        .describe("合规来源、生成标识和水印元数据"),
      subtitles: z
        .string()
        .optional()
        .describe("整片字幕文本（SRT/WebVTT），时间轴按全片计，会按各段时长自动切片后分别烧录"),
      subtitlesPath: z.string().optional().describe("整片字幕文件绝对路径（.srt/.vtt/.ass）"),
      subtitleFont: z.string().optional().describe("字幕字体名，默认按系统挑中文字体"),
      workers: z.number().int().min(1).max(4).optional().describe("每段并行采集页面数，默认 1"),
      frameSync: z
        .enum(["single", "double"])
        .optional()
        .describe("每帧定位后等几帧 rAF 再截图，默认 single（更快，画面与 double 逐帧一致）"),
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
      dryRun: z.boolean().optional().describe("只估算帧数、磁盘占用和耗时，不创建任务或渲染"),
      budgetBytes: z.number().int().min(0).optional().describe("本次允许的估算磁盘占用上限（字节），0 表示不限"),
      budgetSeconds: z.number().min(0).optional().describe("本次允许的估算渲染秒数上限，0 表示不限"),
      idempotencyKey: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("幂等键：同一键和同一参数重试时复用原任务，不重复渲染。未提供时使用 MCP 请求 id。"),
      waitSec: z.number().min(1).max(240).optional().describe("同步等待上限（秒），默认 40"),
    },
  },
  async (args, extra) => {
    const identity = idempotencyIdentity("render_storyboard", args, extra);
    if (identity) {
      const existing = await findIdempotentJob(identity);
      if (existing && "fingerprintMismatch" in existing) {
        return toolError("❌ 幂等键已用于另一组 render_storyboard 参数，请换一个 idempotencyKey。");
      }
      if (existing) {
        rememberJob(existing);
        await Promise.race([
          existing.done,
          new Promise((resolve) => setTimeout(resolve, (args.waitSec ?? 40) * 1000)),
        ]);
        return {
          content: [
            {
              type: "text",
              text: `♻️ 幂等重试复用既有任务 ${existing.id}\n${jobSummary(existing)}`,
            },
          ],
          ...(existing.status === "error" || existing.status === "cancelled" ? { isError: true } : {}),
        };
      }
    }

    const { segments } = args;
    // 校验失败走 isError 结果，不要 throw：抛出去客户端只看到「tool call failed」，
    // 拿不到「第几段缺 page」这种可操作的信息。
    const missing = segments
      .map((s, i) => ({ i: i + 1, s }))
      .filter(({ s }) => !s.page && !s.html && !s.assetPath && !args.page && !args.html && !args.assetPath);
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
            `配音片给 audioPath（自动按音轨时长）；纯画面片给 durationSec；页面音效（pageAudio）也必须显式给 durationSec。`,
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
    const storyboardEstimate = estimateRender({
      width,
      height,
      durationSec: segs.reduce((sum, segment) => sum + segment.durationSec, 0),
      fps,
      keepFrames: args.keepFrames,
    });
    const storyboardBudget = resolveBudget();
    const storyboardBudgetBytes = args.budgetBytes ?? storyboardBudget.maxBytes;
    const storyboardBudgetSeconds = args.budgetSeconds ?? storyboardBudget.maxSeconds;
    if (args.dryRun) {
      return {
        content: [{
          type: "text",
          text:
            `📊 分镜预估（未创建任务）\n` +
            `段数：${segs.length} · 帧数：${storyboardEstimate.frames}\n` +
            `预计成片：${formatMB(storyboardEstimate.estimatedOutputBytes)} · 帧缓存：${formatMB(storyboardEstimate.estimatedFrameBytes)}\n` +
            `预计临时磁盘：${formatMB(storyboardEstimate.estimatedTempBytes)} · 预计耗时：${storyboardEstimate.estimatedSeconds}s`,
        }],
        structuredContent: {
          dryRun: true,
          segmentCount: segs.length,
          durationSec: segs.reduce((sum, segment) => sum + segment.durationSec, 0),
          ...storyboardEstimate,
          budgetBytes: storyboardBudgetBytes,
          budgetSeconds: storyboardBudgetSeconds,
        },
      };
    }
    if (storyboardBudgetBytes > 0 && storyboardEstimate.estimatedDiskBytes > storyboardBudgetBytes) {
      return toolError(
        `❌ 渲染预算不足：预计磁盘占用 ${formatMB(storyboardEstimate.estimatedDiskBytes)}，上限 ${formatMB(storyboardBudgetBytes)}。`,
      );
    }
    if (storyboardBudgetSeconds > 0 && storyboardEstimate.estimatedSeconds > storyboardBudgetSeconds) {
      return toolError(
        `❌ 渲染预算不足：预计耗时 ${storyboardEstimate.estimatedSeconds}s，上限 ${storyboardBudgetSeconds}s。`,
      );
    }
    // 分镜的每一段都可能是不同页面：去重后逐个预检，把编译错误一次性报全，
    // 不要让用户在看到「第 3 段失败」之后才知道第 1 段就是坏的。
    {
      const pages = new Set<string>();
      for (const seg of segs) if (seg.page) pages.add(seg.page);
      if (args.page) pages.add(args.page);
      const base = resolveBaseUrl();
      const failures: string[] = [];
      for (const page of pages) {
        const url = /^https?:/i.test(page)
          ? page
          : page.startsWith("file:") || page.startsWith("data:")
            ? ""
            : `${base}${page.startsWith("/") ? page : `/${page}`}`;
        if (!url) continue;
        const preflight = await preflightPage(url);
        if (preflight.blocking.length > 0) failures.push(preflightFailure(preflight, url));
      }
      if (failures.length > 0) return toolError(failures.join("\n\n"));
    }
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
      workDir: workRoot,
      tool: "render_storyboard",
      params: args,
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
        if (args.page || args.html || args.assetPath) globalTarget = await resolveTarget(args);
        const hasSegmentAudio = segs.some((s) => Boolean(s.audioPath) || Boolean(s.pageAudio));

        const segmentFiles: string[] = [];
        let cumulative = 0;

        for (let i = 0; i < segs.length; i += 1) {
          const seg = segs[i];
          const ownTarget = seg.page || seg.html || seg.assetPath ? await resolveTarget(seg) : undefined;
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
            // 该段的页面音效：段内时间轴 = 页面 [startOffsetSec, startOffsetSec+durationSec]，
            // 采集时按同一窗口离线渲染，拼起来正好是整片一条连续音轨
            let segAudioPath = seg.audioPath;
            if (seg.pageAudio && !seg.audioPath) {
              const segPageAudio = path.join(workRoot, `pageaudio-seg-${i + 1}.wav`);
              const captured = await capturePageAudio({
                url: target.url,
                width,
                height,
                durationSec: seg.durationSec,
                fps,
                startOffsetSec,
                waitSelector: seg.waitSelector,
                hideSelectors: seg.hideSelectors,
                outPath: segPageAudio,
                signal: controller.signal,
              });
              segAudioPath = captured.path;
              console.error(
                `[mcp-video] ${id} 第 ${i + 1} 段页面音效 ${captured.durationSec.toFixed(3)}s`,
              );
            }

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
              frameSync: args.frameSync,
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
              complianceLabel: args.compliance?.labelText,
              audioPath: segAudioPath,
              audioVolume: args.audioVolume,
              silenceSec: hasSegmentAudio && !segAudioPath ? seg.durationSec : undefined,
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

        if ((args.audioPath || args.audioTracks?.length) && !hasSegmentAudio) {
          // 整片混音：淡入淡出与响度归一化在这一步统一做（分段编码时全部关掉）。
          // 片长直接量拼好的成片，转场吃掉的那点时长也算得准。
          const concatSec = await probeMediaDuration(concatPath).catch(() => undefined);
          await muxAudio({
            videoPath: concatPath,
            audioPath: args.audioPath,
            tracks: args.audioTracks,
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
        if (args.compliance) {
          await writeComplianceManifest(outputPath, args.compliance, {
            jobId: id,
            tool: "render_storyboard",
            fps,
            durationSec: segs.reduce((sum, segment) => sum + segment.durationSec, 0),
            segments: segs.map((segment) => ({
              page: segment.page,
              html: segment.html ? true : undefined,
              assetPath: segment.assetPath,
              durationSec: segment.durationSec,
              note: segment.note,
            })),
          });
        }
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
    if (identity) await persistIdempotency(identity, job.id);
    await Promise.race([
      job.done,
      new Promise((resolve) => setTimeout(resolve, (args.waitSec ?? 40) * 1000)),
    ]);

    const plan = segs
      .map(
        (s, i) =>
          `${i + 1}. ${s.note ?? s.page ?? (s.html ? "内联 HTML" : s.assetPath ? `素材 ${path.basename(s.assetPath)}` : "续切")} · ${s.durationSec}s` +
          (audioDriven[i] ? "（音轨）" : "") +
          (s.pageAudio && !s.audioPath ? "（页面音效）" : ""),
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
      _meta: {
        ui: { resourceUri: mcpAppResourceUri(id) },
      },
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
      status: z.enum(["queued", "running", "done", "cancelled", "error", "interrupted"]),
      progress: z.object({ done: z.number(), total: z.number() }),
      frames: z.number().optional(),
      sizeBytes: z.number().optional(),
      elapsedSec: z.number().optional(),
      outputPath: z.string(),
      outputPaths: z.array(z.string()).optional(),
      url: z.string(),
      error: z.string().optional(),
      params: z.record(z.string(), z.unknown()).optional(),
      rerenderRecipe: z
        .object({
          tool: z.enum(["render_video", "render_storyboard"]),
          params: z.record(z.string(), z.unknown()),
        })
        .optional(),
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
      outputPaths: job.outputPaths,
      url: job.url,
      error: job.error,
      params: job.params,
      ...(job.tool && job.params
        ? {
            rerenderRecipe: {
              tool: job.tool,
              params: Object.fromEntries(
                Object.entries(job.params).filter(
                  ([key]) => key !== "idempotencyKey" && key !== "waitSec",
                ),
              ),
            },
          }
        : {}),
    };

    if (job.status !== "done") {
      return { content: [{ type: "text", text: jobSummary(job) }], structuredContent: data };
    }
    return {
      _meta: {
        ui: { resourceUri: mcpAppResourceUri(job.id) },
      },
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
  "resume_render",
  {
    title: "恢复中断的渲染任务",
    description:
      "恢复进程重启后标记为 interrupted 的任务。会校验原成片是否已落盘，并用原始参数通过受控子 MCP 重新提交；不会误复用已失效的浏览器进程或部分帧。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      jobId: z.string().describe("中断任务的 jobId"),
      overrides: z.record(z.string(), z.unknown()).optional().describe("可覆盖原参数，如 name、durationSec 或 fps"),
      waitSec: z.number().min(1).max(240).optional().describe("恢复任务同步等待秒数，默认 40"),
      timeoutSec: z.number().min(5).max(600).optional().describe("恢复提交最长等待秒数，默认 300"),
    },
  },
  async (args) => {
    if (!/^[A-Za-z0-9_-]+$/.test(args.jobId)) {
      return toolError(`❌ 任务 id 不合法：${args.jobId}`);
    }
    const original = jobs.get(args.jobId) ?? (await loadJobFromDisk(args.jobId));
    if (!original) return toolError(`❌ 找不到任务 ${args.jobId}`);
    if (original.status === "done") {
      return {
        content: [{ type: "text", text: `任务 ${args.jobId} 已完成，无需恢复。\n成片：${original.outputPath}` }],
      };
    }
    if (original.status !== "interrupted") {
      return toolError(`❌ 任务 ${args.jobId} 当前状态是 ${original.status}，只有 interrupted 状态可恢复`);
    }
    if (!original.tool || !original.params) {
      return toolError(`❌ 任务 ${args.jobId} 缺少原始参数或工具类型，无法恢复`);
    }

    const recipe = { ...original.params };
    delete recipe.idempotencyKey;
    delete recipe.waitSec;
    delete recipe.dryRun;
    Object.assign(recipe, args.overrides ?? {});
    recipe.waitSec = args.waitSec ?? 40;
    recipe.idempotencyKey = `resume-${args.jobId}-${Date.now().toString(36)}`;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve("dist/index.js")],
      stderr: "inherit",
    });
    const client = new Client({ name: "resume-render", version: "0.0.1" }, { capabilities: {} });
    try {
      await client.connect(transport);
      const result = await client.callTool(
        { name: original.tool, arguments: recipe },
        undefined,
        { timeout: (args.timeoutSec ?? 300) * 1000 },
      );
      const resultContent = Array.isArray(result.content)
        ? result.content as Array<{ type?: string; text?: string }>
        : [];
      const text = resultContent.find((item) => item.type === "text")?.text ?? "恢复任务已提交。";
      return {
        content: [{ type: "text", text: `♻️ 已恢复任务 ${args.jobId}\n${text}` }],
        structuredContent: {
          sourceJobId: args.jobId,
          tool: original.tool,
          recipe,
          result: result.structuredContent ?? undefined,
        },
        ...(result.isError ? { isError: true } : {}),
      };
    } catch (err) {
      return toolError(`❌ 恢复任务失败：${errorMessage(err)}`);
    } finally {
      await client.close().catch(() => undefined);
    }
  },
);

server.registerTool(
  "import_asset",
  {
    title: "导入外部图片或视频素材",
    description:
      "下载生成平台或对象存储返回的图片/视频到受控素材目录，并校验 HTTP 类型、大小和私网地址。可直接作为 render_storyboard 的 assetPath。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      url: z.string().url().describe("素材的公开 http(s) URL"),
      name: z.string().optional().describe("自定义素材名，不含扩展名"),
      maxBytesMb: z.number().min(1).max(500).optional().describe("大小上限（MB），默认 500"),
      timeoutSec: z.number().min(1).max(300).optional().describe("下载超时秒数，默认 60"),
      allowPrivateUrl: z.boolean().optional().describe("允许私网地址，仅用于受控开发环境，默认 false"),
    },
  },
  async (args) => {
    try {
      const outputDir = path.join(resolveOutputDir(), "assets");
      const result = await importAsset(args.url, {
        outputDir,
        name: args.name,
        maxBytes: args.maxBytesMb ? Math.round(args.maxBytesMb * 1024 * 1024) : undefined,
        timeoutSec: args.timeoutSec,
        allowPrivate: args.allowPrivateUrl,
      });
      return {
        content: [
          {
            type: "text",
            text:
              `✅ 素材已导入：${result.path}\n` +
              `类型：${result.kind} · ${formatMB(result.sizeBytes)} · 可传给 assetPath`,
          },
          {
            type: "resource_link",
            uri: fileUri(result.path),
            name: result.name,
            mimeType: result.mimeType,
            description: `外部素材导入为 ${result.kind}`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return toolError(`❌ 素材导入失败：${errorMessage(err)}`);
    }
  },
);

server.registerTool(
  "publish_douyin",
  {
    title: "抖音发布包（人工确认优先）",
    description:
      "检查抖音创作者中心登录态，或使用现有发布包上传并可选点击发布。默认只检查登录；publish=false 不会点击发布按钮。",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      checkLogin: z.boolean().optional().describe("只检查登录态并截图，默认 true"),
      packDir: z.string().optional().describe("发布包目录，必须包含 video.mp4、可选 cover.png、title.txt、desc.txt"),
      publish: z.boolean().optional().describe("是否真的点击发布按钮，默认 false"),
    },
  },
  async (args) => {
    const checkLogin = args.checkLogin ?? !args.packDir;
    let argv: string[];
    try {
      argv = buildDouyinPublishArgs({
        packDir: args.packDir,
        checkLogin,
        publish: args.publish ?? false,
      });
    } catch (err) {
      return toolError(`❌ 参数不合法：${errorMessage(err)}`);
    }

    if (!checkLogin && !(args.publish ?? false)) {
      return {
        content: [{
          type: "text",
          text:
            "⚠️ 发布未执行：当前安全模式只允许检查登录，或在用户明确授权后设置 publish=true。\n" +
            `待发布包：${path.resolve(args.packDir ?? "")}`,
        }],
        structuredContent: {
          checkLogin: false,
          publish: false,
          packDir: path.resolve(args.packDir ?? ""),
          dryRun: true,
        },
      };
    }

    const script = path.resolve("scripts/douyin-upload-web.mjs");
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [script, ...argv], {
        cwd: process.cwd(),
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        resolve({ code: null, stdout, stderr: `${stderr}\n发布脚本超时（10 分钟）` });
      }, 10 * 60 * 1000);
      child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: null, stdout, stderr: err.message });
      });
    });

    let payload: Record<string, unknown> | undefined;
    try {
      payload = JSON.parse(
        stdoutJsonLine(result.stdout),
      ) as Record<string, unknown>;
    } catch {
      /* 结果以文本形式保留 */
    }

    if (result.code !== 0) {
      return toolError(
        `❌ 抖音发布操作失败（exit ${result.code ?? "timeout"}）\n` +
        (typeof payload?.error === "string" ? payload.error : result.stderr.slice(-3000)),
      );
    }
    return {
      content: [{
        type: "text",
        text:
          `✅ 抖音发布脚本已返回\n${result.stdout.trim() || result.stderr.trim()}` +
          (payload?.published ? "\n已点击发布按钮。" : ""),
      }],
      structuredContent: payload ?? {
        ok: true,
        stdout: result.stdout,
      },
    };
  },
);

function stdoutJsonLine(stdout: string): string {
  const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => line.startsWith("{")) ?? "";
}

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
      page: z.string().optional().describe("Next.js 路由或完整 URL；本地文件必须 file:/// 绝对地址"),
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

    // 静帧常是出片前的第一枪，编译预检同样提前在这里做
    const stillPreflight = await preflightPage(target.url);
    if (stillPreflight.blocking.length > 0) {
      await target.cleanup?.();
      return toolError(preflightFailure(stillPreflight, target.url));
    }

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
      includeParams: z.boolean().optional().describe("包含每个成片对应任务的原始参数与复刻 recipe，默认 false"),
    },
  },
  async ({ limit, includeParams }) => {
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
        .filter((e) => e.isFile() && /\.(mp4|webm|png|jpg|jpeg|mov|mkv)$/i.test(e.name))
        .map(async (e) => {
          const full = path.join(dir, e.name);
          const stat = await fs.stat(full);
          return { full, name: e.name, size: stat.size, mtime: stat.mtimeMs };
        }),
    );
    files.sort((a, b) => b.mtime - a.mtime);
    const picked = files.slice(0, limit ?? 20);

    const assetRecords: Record<string, unknown>[] = [];
    if (includeParams) {
      try {
        const entries = await fs.readdir(jobsDir(), { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
          try {
            const data = JSON.parse(
              await fs.readFile(path.join(jobsDir(), entry.name), "utf8"),
            ) as Record<string, unknown>;
            assetRecords.push(data);
          } catch {
            /* 损坏记录不影响文件列表 */
          }
        }
      } catch {
        /* jobs 目录不存在时仍返回文件列表 */
      }
    }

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
      structuredContent: {
        outputDir: dir,
        assets: picked.map((file) => {
          const record = assetRecords.find((item) => item.outputPath === file.full);
          const params = record?.params && typeof record.params === "object"
            ? record.params as Record<string, unknown>
            : undefined;
          const tool = record?.tool === "render_video" || record?.tool === "render_storyboard"
            ? record.tool
            : undefined;
          return {
            path: file.full,
            name: file.name,
            sizeBytes: file.size,
            modifiedAt: new Date(file.mtime).toISOString(),
            jobId: typeof record?.id === "string" ? record.id : undefined,
            params,
            rerenderRecipe: tool && params
              ? {
                  tool,
                  params: Object.fromEntries(
                    Object.entries(params).filter(
                      ([key]) => key !== "idempotencyKey" && key !== "waitSec",
                    ),
                  ),
                }
              : undefined,
          };
        }),
      },
    };
  },
);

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

server.registerResource(
  "mcp-app-preview",
  new ResourceTemplate("ui://mcp-video/preview/{jobId}", {
    list: undefined,
  }),
  {
    title: "MCP App 成片预览",
    description: "在支持 MCP Apps 的客户端对话里展示已完成成片的资源清单",
    mimeType: "text/html;profile=mcp-app",
  },
  async (uri, variables) => {
    const jobIdValue = variables.jobId;
    const jobId = Array.isArray(jobIdValue) ? jobIdValue[0] : jobIdValue;
    if (!jobId || !/^[A-Za-z0-9_-]+$/.test(jobId)) {
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/html;profile=mcp-app",
          text: previewAppPage("无效任务", []),
        }],
      };
    }
    const job = jobs.get(jobId) ?? (await loadJobFromDisk(jobId));
    if (!job || job.status !== "done") {
      return {
        contents: [{
          uri: uri.href,
          mimeType: "text/html;profile=mcp-app",
          text: previewAppPage(jobId, []),
        }],
      };
    }
    const paths = job.outputPaths?.length ? job.outputPaths : [job.outputPath];
    const assets: PreviewAsset[] = paths
      .filter((filePath) => filePath && fsSync.existsSync(filePath))
      .map((filePath) => ({
        name: path.basename(filePath),
        path: filePath,
        mimeType: previewMimeType(filePath),
      }));
    return {
      contents: [{
        uri: uri.href,
        mimeType: "text/html;profile=mcp-app",
        text: previewAppPage(jobId, assets),
      }],
    };
  },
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
              "1. `check_dev_server` 确认页面服务在跑（它会自己读 .next/dev/lock 找端口，并做一次编译预检）；连不上就提示我先 `npm run dev`，不要自己乱改项目。",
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
  "render_template",
  {
    title: "结构化视频模板",
    description: "把标题卡、新闻卡、倒计时、图表或名言生成成可直接渲染的内联 HTML。",
    argsSchema: {
      template: z.enum(TEMPLATE_TYPES).describe("模板类型"),
      title: z.string().describe("主标题；倒计时模板传秒数数字"),
      subtitle: z.string().optional().describe("副标题、来源或作者"),
      items: z.string().optional().describe("新闻条目或图表标签；支持逗号分隔或 JSON 字符串数组"),
      accent: z.string().optional().describe("强调色，十六进制颜色"),
      durationSec: z.string().optional().describe("成片时长（秒），默认 6"),
      size: z.enum(["vertical", "square", "landscape", "portrait"]).optional().describe("画布比例"),
    },
  },
  (args) => {
    const parsedDuration = Number(args.durationSec);
    const durationSec = args.durationSec && Number.isFinite(parsedDuration)
      ? Math.min(180, Math.max(0.2, parsedDuration))
      : 6;
    const size = args.size ?? "vertical";
    let templateItems: string[] | undefined;
    if (args.items) {
      try {
        const parsed = JSON.parse(args.items) as unknown;
        templateItems = Array.isArray(parsed)
          ? parsed.filter((item): item is string => typeof item === "string")
          : args.items.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      } catch {
        templateItems = args.items.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
      }
    }
    const html = renderTemplateHtml({
      template: args.template,
      title: args.title,
      subtitle: args.subtitle,
      items: templateItems,
      accent: args.accent,
      durationSec,
      size,
    });
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: [
            `用下面已生成的结构化模板渲染 ${durationSec} 秒视频：`,
            `先用 render_still 传这个 html 和 size=${size} 预览构图；用户确认后再调用 render_video。`,
            "",
            "HTML：",
            "```html",
            html,
            "```",
          ].join("\n"),
        },
      }],
    };
  },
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

  return server;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 10 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error("请求体超过 10 MB");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const body = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("请求体不是合法 JSON");
  }
}

export interface HttpServerHandle {
  /** 实际监听端口（传 0 时由系统分配） */
  port: number;
  close: () => Promise<void>;
}

// 供 HTTP 层测试用：`port: 0` 起临时端口，`installSignalHandlers: false` 不抢进程信号
export async function startHttpServer(args: {
  host: string;
  port: number;
  token: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  rateLimitMax: number;
  rateLimitWindowMs: number;
  /** 测试里关掉，避免抢进程的 SIGINT/SIGTERM */
  installSignalHandlers?: boolean;
}): Promise<HttpServerHandle> {
  // 每个客户端会话一套 server + transport：SDK 的 Server 只能初始化一次，
  // 共用一套时第二个客户端 initialize 会被拒（Server already initialized），
  // 客户端重启就只能重启服务。按 mcp-session-id 分桶后重连即新会话。
  const sessions = new Map<
    string,
    { server: McpServer; transport: StreamableHTTPServerTransport; lastSeen: number }
  >();
  // 客户端不打招呼就断线（进程被杀、网络断）时 transport.onclose 不会触发，
  // 会话会一直挂在 Map 里。超过这个空闲时长就回收，避免长期运行越攒越多。
  const SESSION_IDLE_MS = Number(process.env.VIDEO_MCP_SESSION_IDLE_MS ?? 60 * 60 * 1000);

  async function createSession(): Promise<{
    server: McpServer;
    transport: StreamableHTTPServerTransport;
  }> {
    const sessionServer = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        sessions.set(id, { server: sessionServer, transport, lastSeen: Date.now() });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await sessionServer.connect(transport);
    return { server: sessionServer, transport };
  }

  const rateBuckets = new Map<string, RateLimitBucket>();

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const cors = corsHeaders(
        typeof req.headers.origin === "string" ? req.headers.origin : undefined,
        args.allowedOrigins,
      );

      // 场景子域名 `<id>.scene.localhost[:port]`：整台虚拟主机都属于这一个场景，
      // 路径原样转发（不再改写 HTML），页面因此与预览壳同源、且路径形状与源站一致。
      const sceneHostId = sceneIdFromHost(req.headers.host);
      if (sceneHostId) {
        const scene = getScenePreview(sceneHostId);
        if (!scene || !sceneProxyOrigin(scene.targetUrl)) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Scene preview not found or expired");
          return;
        }
        if (url.pathname === SCENE_PREVIEW_PATH || url.pathname === `${SCENE_PREVIEW_PATH}/`) {
          if (
            !bearerAuthorized(req.headers.authorization, args.token) &&
            !queryTokenAuthorized(req, args.token)
          ) {
            res.writeHead(401, {
              "content-type": "application/json",
              "www-authenticate": "Bearer",
            });
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
          }
          if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405, { allow: "GET, HEAD" });
            res.end();
            return;
          }
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(renderScenePreviewPage(scene));
          return;
        }
        await proxySceneRequest({
          scene,
          rest: req.url ?? "/",
          method: req.method ?? "GET",
          headers: req.headers,
          res,
        });
        return;
      }

      if (!hostAllowed(req.headers.host, args.allowedHosts)) {
        res.writeHead(403, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ error: "Forbidden host" }));
        return;
      }
      if (
        req.headers.origin &&
        !originAllowed(
          typeof req.headers.origin === "string" ? req.headers.origin : undefined,
          args.allowedOrigins,
        )
      ) {
        res.writeHead(403, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ error: "Forbidden origin" }));
        return;
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, cors);
        res.end();
        return;
      }
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ ok: true, name: "mcp-video", version: VERSION }));
        return;
      }
      if (
        !url.pathname.startsWith("/mcp") &&
        !url.pathname.startsWith("/preview/") &&
        !url.pathname.startsWith("/assets/") &&
        !url.pathname.startsWith("/scene/")
      ) {
        res.writeHead(404, { "content-type": "application/json", ...cors });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }
      const clientKey = req.socket.remoteAddress ?? "unknown";
      if (
        !rateLimitAllowed(
          rateBuckets,
          clientKey,
          args.rateLimitMax,
          args.rateLimitWindowMs,
        )
      ) {
        res.writeHead(429, {
          "content-type": "application/json",
          "retry-after": String(Math.ceil(args.rateLimitWindowMs / 1000)),
          ...cors,
        });
        res.end(JSON.stringify({
          error: "Too many requests",
          limit: args.rateLimitMax,
          windowMs: args.rateLimitWindowMs,
        }));
        return;
      }
      // 代理前缀是能力 URL：iframe 里的资源请求带不上 ?token=，靠场景 UUID 保密性放行，
      // 且只能转发到该场景登记的 origin。
      const authorized =
        bearerAuthorized(req.headers.authorization, args.token) ||
        queryTokenAuthorized(req, args.token);
      if (!authorized) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": "Bearer",
          ...cors,
        });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }

      if (url.pathname.startsWith("/scene/")) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" });
          res.end();
          return;
        }
        const rest = decodeURIComponent(url.pathname.slice("/scene/".length));
        const parts = rest.split("/").filter(Boolean);
        const sceneId = parts[0] ?? "";
        const sub = parts[1] ?? "";
        if (!/^[A-Za-z0-9_-]+$/.test(sceneId) || parts.length > 2) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid scene id" }));
          return;
        }
        const scene = getScenePreview(sceneId);
        if (!scene) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Preview not found or expired" }));
          return;
        }
        // 外部 http(s) 场景：跳到场景子域名上的同源预览壳（路径与原站一致，
        // 页面才能和 iframe 同源、直接调 window.__seek）。内联 / 本地文件留在本域。
        if (sub === "" && sceneProxyOrigin(scene.targetUrl)) {
          const portPart = /:(\d+)$/.exec(req.headers.host ?? "")?.[1];
          const target =
            `http://${sceneHost(scene.id)}${portPart ? `:${portPart}` : ""}` +
            `${SCENE_PREVIEW_PATH}?token=${encodeURIComponent(args.token)}`;
          res.writeHead(302, { location: target, "cache-control": "no-store" });
          res.end();
          return;
        }
        if (sub === "page") {
          const filePath = sceneInlineFilePath(scene);
          if (!filePath || !fsSync.existsSync(filePath)) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Inline page missing" }));
            return;
          }
          const html = await fs.readFile(filePath, "utf8");
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            ...cors,
          });
          res.end(html);
          return;
        }
        if (sub !== "") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          ...cors,
        });
        res.end(renderScenePreviewPage(scene));
        return;
      }

      if (url.pathname.startsWith("/preview/")) {
        if (req.method !== "GET") {
          res.writeHead(405, { allow: "GET" });
          res.end();
          return;
        }
        const jobId = decodeURIComponent(url.pathname.slice("/preview/".length));
        if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid job id" }));
          return;
        }
        const job = jobs.get(jobId) ?? (await loadJobFromDisk(jobId));
        if (!job || job.status !== "done") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Asset not ready" }));
          return;
        }
        const paths = job.outputPaths?.length ? job.outputPaths : [job.outputPath];
        const assets: PreviewAsset[] = paths
          .filter((filePath) => filePath && fsSync.existsSync(filePath))
          .map((filePath) => ({
            name: path.basename(filePath),
            path: filePath,
            mimeType: previewMimeType(filePath),
          }));
        if (assets.length === 0) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Asset file missing" }));
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          ...cors,
        });
        res.end(previewPage(jobId, assets));
        return;
      }

      if (url.pathname.startsWith("/assets/")) {
        if (req.method !== "GET" && req.method !== "HEAD") {
          res.writeHead(405, { allow: "GET, HEAD" });
          res.end();
          return;
        }
        const rest = url.pathname.slice("/assets/".length);
        const slash = rest.indexOf("/");
        if (slash <= 0) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid asset url" }));
          return;
        }
        const jobId = decodeURIComponent(rest.slice(0, slash));
        const name = decodeURIComponent(rest.slice(slash + 1));
        if (!/^[A-Za-z0-9_-]+$/.test(jobId) || !name || name.includes("/") || name.includes("\\")) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid asset url" }));
          return;
        }
        const job = jobs.get(jobId) ?? (await loadJobFromDisk(jobId));
        if (!job || job.status !== "done") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Asset not ready" }));
          return;
        }
        const paths = job.outputPaths?.length ? job.outputPaths : [job.outputPath];
        const filePath = paths.find((item) => path.basename(item) === name);
        if (!filePath || !fsSync.existsSync(filePath)) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Asset file missing" }));
          return;
        }

        const stat = fsSync.statSync(filePath);
        const mimeType = previewMimeType(filePath);
        const range = req.headers.range;
        if (range && /^bytes=\d*-\d*$/.test(range)) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range);
          const start = match?.[1] ? Number(match[1]) : 0;
          const end = match?.[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
            res.writeHead(416, { "content-range": `bytes */${stat.size}` });
            res.end();
            return;
          }
          res.writeHead(206, {
            "content-type": mimeType,
            "content-length": end - start + 1,
            "accept-ranges": "bytes",
            "content-range": `bytes ${start}-${end}/${stat.size}`,
            "cache-control": "private, no-store",
            ...cors,
          });
          if (req.method === "HEAD") res.end();
          else fsSync.createReadStream(filePath, { start, end }).pipe(res);
          return;
        }

        res.writeHead(200, {
          "content-type": mimeType,
          "content-length": stat.size,
          "accept-ranges": "bytes",
          "cache-control": "private, no-store",
          ...cors,
        });
        if (req.method === "HEAD") res.end();
        else fsSync.createReadStream(filePath).pipe(res);
        return;
      }

      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      try {
        let parsedBody: unknown = undefined;
        if (req.method === "POST") parsedBody = await readJsonBody(req);

        const headerSessionId = req.headers["mcp-session-id"];
        const sessionId = Array.isArray(headerSessionId) ? headerSessionId[0] : headerSessionId;
        const known = sessionId ? sessions.get(sessionId) : undefined;

        // 带已知会话 ID：交给该会话自己的 transport（含 GET 的 SSE 流与 DELETE 关闭）
        if (known) {
          known.lastSeen = Date.now();
          await known.transport.handleRequest(req, res, parsedBody);
          return;
        }

        // 没有会话 ID（或 ID 未知，说明服务端已经没有这个会话）且这是 initialize：
        // 新建一套 server + transport。这就是「客户端重连不用重启服务」的关键路径。
        const isInitialize =
          req.method === "POST" &&
          typeof parsedBody === "object" &&
          parsedBody !== null &&
          (parsedBody as { method?: unknown }).method === "initialize";
        if (isInitialize) {
          const fresh = await createSession();
          await fresh.transport.handleRequest(req, res, parsedBody);
          return;
        }

        res.writeHead(sessionId ? 404 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: sessionId
              ? "Session not found or expired; send initialize to start a new session"
              : "Bad Request: expected initialize",
          },
          id: null,
        }));
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32700, message: errorMessage(err) },
            id: null,
          }));
        }
      }
    })().catch((err) => {
      console.error("[mcp-video] HTTP 请求处理失败：", err);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    });
  });

  // WebSocket upgrade：预览代理要转发 Next dev 的 HMR，否则客户端组件不挂载
  httpServer.on("upgrade", (req, socket, head) => {
    const sceneId = sceneIdFromHost(req.headers.host);
    const proxyScene = sceneId ? getScenePreview(sceneId) : undefined;
    if (!proxyScene) {
      socket.destroy();
      return;
    }
    proxySceneUpgrade({
      scene: proxyScene,
      rest: req.url ?? "/",
      req,
      socket,
      head,
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(args.port, args.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const boundPort = typeof address === "object" && address ? address.port : args.port;
  activeHttpServer = { host: args.host, port: boundPort, token: args.token };

  console.error(
    `[mcp-video] v${VERSION} 已就绪（Streamable HTTP http://${args.host}:${boundPort}/mcp）`,
  );

  // 长期运行的 HTTP 服务需要定期清理过期任务/幂等键，否则目录会无限堆积
  const pruneTimer = setInterval(() => void pruneJobRecords(), 6 * 3600 * 1000);
  pruneTimer.unref();
  // 预览会话 TTL 较短（30 分钟），单独用短周期清理并回收落地的临时 HTML
  const scenePruneTimer = setInterval(() => void pruneScenePreviews(), 5 * 60 * 1000);
  scenePruneTimer.unref();
  // 回收长时间没动静的 HTTP 会话（客户端异常退出不会发 DELETE）
  const sessionSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastSeen < SESSION_IDLE_MS) continue;
      sessions.delete(id);
      void session.transport.close().catch(() => undefined);
      void session.server.close().catch(() => undefined);
    }
  }, 10 * 60 * 1000);
  sessionSweepTimer.unref();

  const shutdown = async () => {
    clearInterval(pruneTimer);
    clearInterval(scenePruneTimer);
    clearInterval(sessionSweepTimer);
    for (const { server: sessionServer, transport } of sessions.values()) {
      await transport.close().catch(() => undefined);
      await sessionServer.close().catch(() => undefined);
    }
    sessions.clear();
    // 长连接的预览 / SSE 客户端不断开的话 close() 会一直等（进程收到 SIGTERM 时尤其明显）
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };
  if (args.installSignalHandlers !== false) {
    process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
    process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
  }

  return { port: boundPort, close: shutdown };
}

async function main() {
  const sub = process.argv[2];
  if (sub === "--http") {
    const argv = process.argv.slice(3);
    const flag = (name: string) => {
      const i = argv.indexOf(`--${name}`);
      return i === -1 ? undefined : argv[i + 1];
    };
    const portValue = Number(flag("port") ?? process.env.VIDEO_MCP_HTTP_PORT ?? "3001");
    const port = Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535
      ? portValue
      : 3001;
    const host = flag("host") ?? process.env.VIDEO_MCP_HTTP_HOST ?? "127.0.0.1";
    const token = flag("token") ?? process.env.VIDEO_MCP_HTTP_TOKEN;
    const allowedHosts = parseCsvList(process.env.VIDEO_MCP_HTTP_ALLOWED_HOSTS);
    const allowedOrigins = parseCsvList(process.env.VIDEO_MCP_HTTP_ALLOWED_ORIGINS);
    const rateLimitMax = positiveNumberEnv(
      process.env.VIDEO_MCP_HTTP_RATE_LIMIT,
      120,
    );
    const rateLimitWindowMs = positiveNumberEnv(
      process.env.VIDEO_MCP_HTTP_RATE_WINDOW_MS,
      60_000,
    );
    if (!token || token.length < 16) {
      console.error(
        "[mcp-video] HTTP 模式必须提供至少 16 位令牌：用 --token 或环境变量 VIDEO_MCP_HTTP_TOKEN。",
      );
      process.exitCode = 1;
      return;
    }
    await pruneJobRecords();
    await startHttpServer({
      host,
      port,
      token,
      allowedHosts,
      allowedOrigins,
      rateLimitMax,
      rateLimitWindowMs,
    });
    return;
  }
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
        "  node dist/index.js --http --port 3001 --host 127.0.0.1 --token <16位以上令牌>",
        "  node dist/index.js render --page /render/demo --duration auto --name demo",
        "  node dist/index.js still  --page /render/demo --at 2 --name cover",
        "  node dist/index.js poster --video renders/demo.mp4 --at 3 --format jpg --name cover",
        "  node dist/index.js doctor             （环境自检：ffmpeg / 浏览器 / 目录 / 页面服务）",
        "  node dist/index.js doctor --json      （机器可读，供脚本判退出码）",
        "  node dist/index.js clean --dry-run    （清理配额演练：先看会删什么）",
        "  node dist/index.js clean              （按 配额/保留天数 真删，保底留最新 10 个）",
        "",
        "  说明：preview_scene 工具、/scene/<id> 源页面预览与 /preview/<jobId> 成片预览",
        "        都挂在常驻 HTTP 服务上，仅 MCP / HTTP 形态可用；CLI 没有预览子命令，",
        "        命令行核对画面用 still --at <秒> 出静帧。",
        "",
        "命令行的 render 参数：--page --duration(秒 / auto=页面声明 / audio=音轨时长) --fps --size --sizes(vertical,square,landscape 逗号分隔，多比例一次出) --transparent(透明底) --transparent-format(webm/hevc；hevc 未验证会拒绝) --name --out-dir --crf --audio --volume --audio-tracks('[{\"path\":\"...\",\"atSec\":2.5,\"volume\":0.8}]') --bgm --bgm-volume --page-audio(导出页面 Web Audio 合成的声音) --page-audio-volume --audio-fade-in --audio-fade-out --no-duck --loudnorm(-14) --no-loudnorm --shards(默认自动，给 1 强制单进程) --frame-sync(single/double，默认 single) --subtitles --subtitle-font --compliance-label(AI生成内容) --wait-selector --workers --keep-frames --dry-run --budget-bytes --budget-seconds",
        "命令行的 poster 参数：--video --at --format(png/jpg) --name --out-dir",
        "命令行的 clean 参数：--dry-run --quota-gb --days --keep-latest --json",
        "",
        "关于 --page：Next.js 路由写 /render/demo，本地文件必须写 file:/// 绝对地址，",
        "  例：--page \"file:///E:/ai/mcp-video/test/bench-scene.html\"",
        "  直接写本地路径（./scene.html、E:\\a\\scene.html）会被当成路由拼到 BASE_URL 后面，出的是 404 空白片。",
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
  const server = createMcpServer();
  await server.connect(transport);
  console.error(`[mcp-video] v${VERSION} 已就绪（stdio）`);
}

// 被当模块 import 时（单元测试、HTTP 路由测试）不要顺手起 stdio 服务。
// 用 realpath 比较，`npm i -g` 后的 bin 软链也能正确认成「直接运行」。
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fsSync.realpathSync(entry) === fsSync.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error("[mcp-video] 启动失败：", err);
    process.exit(1);
  });
}




