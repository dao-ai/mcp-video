#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import {
  captureFrames,
  captureStill,
  concatSegments,
  encodeFrames,
  muxAudio,
  probePageDuration,
  probeVideo,
  type CaptureOptions,
} from "./render.js";
import { resolveBaseUrl, resolveOutputDir, resolveWorkDir, slugify } from "./env.js";

const VERSION = "0.1.0";

const SIZE_PRESETS = {
  vertical: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 },
  landscape: { width: 1920, height: 1080 },
  portrait: { width: 1080, height: 1350 },
} as const;

type SizePreset = keyof typeof SIZE_PRESETS;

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
      url: `file:///${file.replace(/\\/g, "/")}`,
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

function resolveViewport(
  preset: SizePreset | undefined,
  width: number | undefined,
  height: number | undefined,
): { width: number; height: number } {
  if (width && height) return { width, height };
  const base = SIZE_PRESETS[preset ?? "vertical"];
  return { width: width ?? base.width, height: height ?? base.height };
}

function formatMB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function fileUri(p: string): string {
  return `file:///${p.replace(/\\/g, "/")}`;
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

type JobStatus = "running" | "done" | "error";

interface RenderJob {
  id: string;
  status: JobStatus;
  url: string;
  outputPath: string;
  createdAt: number;
  progress: { done: number; total: number };
  frames?: number;
  sizeBytes?: number;
  elapsedSec?: number;
  error?: string;
  audioPath?: string;
  done: Promise<void>;
}

const jobs = new Map<string, RenderJob>();
const JOB_KEEP = 50;

function rememberJob(job: RenderJob) {
  jobs.set(job.id, job);
  if (jobs.size > JOB_KEEP) {
    const oldest = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (oldest) jobs.delete(oldest.id);
  }
}

function jobSummary(job: RenderJob): string {
  const head = { running: "⏳ 渲染中", done: "🎬 已完成", error: "❌ 失败" }[job.status];
  const lines = [
    `${head}：${path.basename(job.outputPath)}（任务 ${job.id}）`,
    `来源 ${job.url}`,
  ];
  if (job.status === "running") {
    lines.push(`进度 ${job.progress.done}/${job.progress.total} 帧`);
  }
  if (job.status === "done") {
    lines.push(
      `${job.frames} 帧 · ${job.elapsedSec}s 渲染 · ${formatMB(job.sizeBytes ?? 0)}`,
      job.outputPath,
    );
  }
  if (job.status === "error") lines.push(job.error ?? "未知错误");
  return lines.join("\n");
}

/* ------------------------------ 命令行入口 ------------------------------ */
/* 计划任务/脚本没有 MCP 客户端，需要一条一次性的出片命令：
   node dist/index.js render --page /render/brief --duration auto --name brief */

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

async function runCli(command: "render" | "still", argv: string[]): Promise<number> {
  const flags = parseCliArgs(argv);
  const asString = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  const asNumber = (k: string) => {
    const v = asString(k);
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  const page = asString("page") ?? asString("url");
  if (!page) {
    console.error("❌ 缺少 --page（Next.js 路由如 /render/brief，或完整 URL）");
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

  const durationFlag = asString("duration") ?? "6";
  let durationSec: number;
  if (durationFlag === "auto") {
    const probed = await probePageDuration({ url, width, height, waitSelector });
    if (!probed) {
      console.error("❌ --duration auto 失败：页面没有声明 window.__meta.durationSec");
      return 3;
    }
    durationSec = probed;
  } else {
    durationSec = Number(durationFlag);
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      console.error(`❌ --duration 取值不合法：${durationFlag}`);
      return 2;
    }
  }

  const stamp = Date.now();
  const outputPath = path.join(outputDir, `${slugify(name)}-${stamp}.mp4`);
  const framesDir = path.join(resolveWorkDir(), `cli-${stamp}`);
  const startedAt = Date.now();

  const result = await captureFrames({
    url,
    width,
    height,
    durationSec,
    fps,
    framesDir,
    waitSelector,
    workers: Math.round(asNumber("workers") ?? 1),
    onProgress: (done, total) => {
      if (done % Math.max(1, Math.round(total / 10)) !== 0 && done !== total) return;
      console.error(`  采集 ${done}/${total} 帧`);
    },
  });

  await encodeFrames({
    framesDir,
    ext: result.ext,
    fps,
    outputPath,
    crf: asNumber("crf"),
    audioPath: asString("audio"),
    audioVolume: asNumber("volume"),
    bgmPath: asString("bgm"),
    bgmVolume: asNumber("bgm-volume"),
  });

  const info = await probeVideo(outputPath);
  const elapsedSec = Math.round((Date.now() - startedAt) / 100) / 10;
  if (!flags["keep-frames"]) await fs.rm(framesDir, { recursive: true, force: true });

  console.log(
    JSON.stringify(
      {
        ok: true,
        output: outputPath,
        url,
        width,
        height,
        fps,
        durationSec,
        frames: result.frames,
        sizeBytes: info.sizeBytes,
        elapsedSec,
      },
      null,
      2,
    ),
  );
  return 0;
}

/* -------------------------------- MCP 服务 -------------------------------- */

const server = new McpServer(
  { name: "nextjs-video-mcp", version: VERSION },
  {
    instructions: [
      "把 Next.js 页面渲染成 MP4 的服务。出片流程固定为三步：",
      "1. check_dev_server 确认 http://localhost:3000 在跑（没跑先 npm run dev）；",
      "2. render_still 出一帧让用户确认构图；",
      "3. render_video 出片，超时返回 jobId 时用 get_render 轮询，成片在 renders 目录，可用 list_renders 找。",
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
      durationSec: z.number().min(0.2).max(180).optional().describe("时长（秒），默认 6"),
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
      crf: z.number().int().min(8).max(30).optional().describe("画质参数，越小越清晰越大，默认 18"),
      workers: z
        .number()
        .int()
        .min(1)
        .max(4)
        .optional()
        .describe("并行采集页面数，默认 1。本机实测并行反而更慢，除非机器多核够快再调大"),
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
    const durationSec = args.durationSec ?? 6;
    const stamp = Date.now();
    const id = `r${stamp.toString(36)}`;
    const outputPath = path.join(resolveOutputDir(), `${slugify(args.name ?? "video")}-${stamp}.mp4`);
    const framesDir = path.join(resolveWorkDir(), `frames-${id}`);

    const capture: CaptureOptions = {
      url: target.url,
      width,
      height,
      durationSec,
      fps,
      framesDir,
      waitSelector: args.waitSelector,
      hideSelectors: args.hideSelectors,
      startOffsetSec: args.startOffsetSec,
      workers: args.workers ?? 1,
      onProgress: (done, total) => {
        job.progress = { done, total };
        // 规范：只有客户端在 _meta.progressToken 里要了进度，才允许回通知
        const progressToken = extra?._meta?.progressToken;
        if (progressToken === undefined) return;
        const step = Math.max(1, Math.round(total / 5));
        if (done !== total && done % step !== 0) return;
        void extra.sendNotification({
          method: "notifications/progress",
          params: { progressToken, progress: done, total, message: `采集 ${done}/${total} 帧` },
        });
      },
    };

    const job: RenderJob = {
      id,
      status: "running",
      url: target.url,
      outputPath,
      createdAt: stamp,
      progress: { done: 0, total: Math.round(durationSec * fps) },
      audioPath: args.audioPath,
      done: Promise.resolve(),
    };

    job.done = (async () => {
      const startedAt = Date.now();
      try {
        const captureResult = await captureFrames(capture);
        const captureMs = Date.now() - startedAt;
        await encodeFrames({
          framesDir,
          ext: captureResult.ext,
          fps,
          outputPath,
          crf: args.crf,
          audioPath: args.audioPath,
          audioVolume: args.audioVolume,
          bgmPath: args.bgmPath,
          bgmVolume: args.bgmVolume,
        });
        console.error(
          `[nextjs-video-mcp] ${id} 采集 ${captureResult.frames} 帧 ${(captureMs / 1000).toFixed(1)}s，编码 ${((Date.now() - startedAt - captureMs) / 1000).toFixed(1)}s`,
        );
        const info = await probeVideo(outputPath);
        job.frames = captureResult.frames;
        job.sizeBytes = info.sizeBytes;
        job.elapsedSec = Math.round((Date.now() - startedAt) / 100) / 10;
        job.status = "done";
        if (!args.keepFrames) await fs.rm(framesDir, { recursive: true, force: true });
        else console.error(`[nextjs-video-mcp] 中间帧保留在 ${framesDir}`);
      } catch (err) {
        job.status = "error";
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        await target.cleanup?.();
      }
    })();

    rememberJob(job);

    const waitMs = (args.waitSec ?? 40) * 1000;
    await Promise.race([job.done, new Promise((resolve) => setTimeout(resolve, waitMs))]);

    if (job.status === "error") {
      return { content: [{ type: "text", text: jobSummary(job) }], isError: true };
    }

    if (job.status !== "done") {
      return {
        content: [
          {
            type: "text",
            text:
              `⏳ 已开始渲染，任务 id：${id}\n` +
              `参数 ${width}x${height} · ${fps}fps · ${durationSec}s（约 ${Math.round(durationSec * fps)} 帧）\n` +
              `稍后调用 get_render（jobId: ${id}）查询结果。`,
          },
        ],
      };
    }

    return {
      content: [
        { type: "text", text: `${jobSummary(job)}\n音轨：${args.audioPath ?? "无"}` },
        {
          type: "resource_link",
          uri: fileUri(outputPath),
          name: path.basename(outputPath),
          mimeType: "video/mp4",
          description: `渲染自 ${target.url}`,
        },
      ],
    };
  },
);

server.registerTool(
  "render_storyboard",
  {
    title: "分镜批量出片（多段渲染 + 自动拼接）",
    description:
      "【长片用这个】一次调用出整片：按 segments 逐个渲染，再 ffmpeg 拼接成一条 MP4；每段独立编码、单独失败可重试，天然避免客户端超时。两种用法——①同一个页面续切：只给全局 page/html，各段只给 durationSec，第 N 段自动从前面累计时长处接着渲染（不用写 startOffsetSec）；②多页拼装：每段各自给 page 或 html。每段可单独配 audioPath（有任一段带音轨时，其余段自动补等长静音以保持音轨一致）。长片会先返回 jobId，用 get_render 轮询。",
    inputSchema: {
      segments: z
        .array(
          z.object({
            page: z.string().optional().describe("该段的路由或完整 URL，省略则用全局 page"),
            html: z.string().optional().describe("该段的内联 HTML，省略则用全局 html"),
            durationSec: z.number().min(0.2).max(120).describe("该段时长（秒）"),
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
      workers: z.number().int().min(1).max(4).optional().describe("每段并行采集页面数，默认 1"),
      keepFrames: z.boolean().optional().describe("保留中间帧，默认 false"),
      waitSec: z.number().min(1).max(240).optional().describe("同步等待上限（秒），默认 40"),
    },
  },
  async (args, extra) => {
    const { segments } = args;
    if (!args.page && !args.html && segments.some((s) => !s.page && !s.html)) {
      throw new Error("有分段既没给 page/html，也没有全局 page/html 可继承。");
    }

    const { width, height } = resolveViewport(args.size, args.width, args.height);
    const fps = args.fps ?? 30;
    const stamp = Date.now();
    const id = `sb${stamp.toString(36)}`;
    const outputPath = path.join(
      resolveOutputDir(),
      `${slugify(args.name ?? "storyboard")}-${stamp}.mp4`,
    );
    const workRoot = path.join(resolveWorkDir(), id);

    const job: RenderJob = {
      id,
      status: "running",
      url: `分镜 · ${segments.length} 段`,
      outputPath,
      createdAt: stamp,
      progress: { done: 0, total: segments.reduce((sum, s) => sum + Math.round(s.durationSec * fps), 0) },
      done: Promise.resolve(),
    };

    const totalSegments = segments.length;

    job.done = (async () => {
      const startedAt = Date.now();
      let globalTarget: ResolvedTarget | undefined;
      try {
        if (args.page || args.html) globalTarget = await resolveTarget(args);
        const hasSegmentAudio = segments.some((s) => Boolean(s.audioPath));

        const segmentFiles: string[] = [];
        let cumulative = 0;

        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i];
          const ownTarget = seg.page || seg.html ? await resolveTarget(seg) : undefined;
          const target = ownTarget ?? globalTarget;
          if (!target) throw new Error(`第 ${i + 1} 段找不到可渲染的页面。`);

          const usingGlobal = !ownTarget;
          const startOffsetSec = seg.startOffsetSec ?? (usingGlobal ? cumulative : 0);
          const segFramesDir = path.join(workRoot, `seg-${i + 1}`);
          const segOutput = path.join(workRoot, `seg-${i + 1}.mp4`);

          try {
            const captureResult = await captureFrames({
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
              onProgress: (done, total) => {
                const before = segments
                  .slice(0, i)
                  .reduce((sum, s) => sum + Math.round(s.durationSec * fps), 0);
                job.progress = { done: before + done, total: job.progress.total };
                if (done === total) {
                  extra?.sendNotification?.({
                    method: "notifications/progress",
                    params: {
                      progressToken: extra?.requestId ?? id,
                      progress: before + done,
                      total: job.progress.total,
                    },
                  });
                }
              },
            });

            await encodeFrames({
              framesDir: segFramesDir,
              ext: captureResult.ext,
              fps,
              outputPath: segOutput,
              crf: args.crf,
              audioPath: seg.audioPath,
              audioVolume: args.audioVolume,
              silenceSec: hasSegmentAudio && !seg.audioPath ? seg.durationSec : undefined,
              trimSec: seg.durationSec,
            });

            segmentFiles.push(segOutput);
          } finally {
            cumulative += seg.durationSec;
            await ownTarget?.cleanup?.();
          }
        }

        const concatPath = path.join(workRoot, "concat.mp4");
        await concatSegments({
          segments: segmentFiles,
          listPath: path.join(workRoot, "list.txt"),
          outputPath: concatPath,
        });

        if (args.audioPath && !hasSegmentAudio) {
          await muxAudio({
            videoPath: concatPath,
            audioPath: args.audioPath,
            outputPath,
            volume: args.audioVolume,
          });
        } else {
          await fs.rename(concatPath, outputPath).catch(async () => {
            await fs.copyFile(concatPath, outputPath);
            await fs.rm(concatPath, { force: true });
          });
        }

        const info = await probeVideo(outputPath);
        job.frames = segments.reduce((sum, s) => sum + Math.round(s.durationSec * fps), 0);
        job.sizeBytes = info.sizeBytes;
        job.elapsedSec = Math.round((Date.now() - startedAt) / 100) / 10;
        job.status = "done";
        console.error(
          `[nextjs-video-mcp] ${id} ${totalSegments} 段 / ${job.frames} 帧，总耗时 ${job.elapsedSec}s`,
        );
        if (!args.keepFrames) await fs.rm(workRoot, { recursive: true, force: true });
      } catch (err) {
        job.status = "error";
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        await globalTarget?.cleanup?.();
      }
    })();

    rememberJob(job);
    await Promise.race([
      job.done,
      new Promise((resolve) => setTimeout(resolve, (args.waitSec ?? 40) * 1000)),
    ]);

    const plan = segments
      .map((s, i) => `${i + 1}. ${s.note ?? s.page ?? (s.html ? "内联 HTML" : "续切")} · ${s.durationSec}s`)
      .join("\n");

    if (job.status === "error") {
      return { content: [{ type: "text", text: `❌ 分镜渲染失败\n${job.error}` }], isError: true };
    }

    if (job.status !== "done") {
      return {
        content: [
          {
            type: "text",
            text:
              `⏳ 分镜渲染已开始，任务 id：${id}\n${plan}\n` +
              `共 ${job.progress.total} 帧 · ${width}x${height} · ${fps}fps\n` +
              `稍后调用 get_render（jobId: ${id}）取成片。`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text",
          text: `${jobSummary(job)}\n分镜：\n${plan}`,
        },
        {
          type: "resource_link",
          uri: fileUri(outputPath),
          name: path.basename(outputPath),
          mimeType: "video/mp4",
          description: `${totalSegments} 段分镜拼接`,
        },
      ],
    };
  },
);

server.registerTool(
  "get_render",
  {
    title: "查询渲染任务",
    description: "按 jobId 查渲染进度与成片路径。任务完成后返回视频文件。",
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      jobId: z.string().describe("render_video 返回的任务 id"),
    },
    outputSchema: {
      jobId: z.string(),
      status: z.enum(["running", "done", "error"]),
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
    const job = jobs.get(jobId);
    if (!job) {
      return {
        content: [{ type: "text", text: `找不到任务 ${jobId}，可能已过期。用 list_renders 看成片。` }],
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

/** 让智能体知道出片约定，不用每次翻文档 */
server.registerResource(
  "render-guide",
  "nextjs-video://guide",
  {
    title: "出片约定与动画时钟",
    description: "怎么写出可在 MCP 里精确出片的 Next.js 页面",
    mimeType: "text/markdown",
  },
  async (uri) => ({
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
          "6. 配乐直接把音频绝对路径传给 `audioPath`，会混成单轨 MP4。",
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
      page: z.string().optional().describe("要渲染的页面路由，如 /render/brief"),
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

server.registerPrompt(
  "daily_brief_video",
  {
    title: "机枢日报 → 竖版晨报视频（一句话跑全链路）",
    description: "解析当天日报、合成旁白、起服务、出片、截封面、推飞书、出发布包，一条命令跑完。",
    argsSchema: {
      date: z.string().optional().describe("日期 yyyy-MM-dd，默认今天"),
      targetSec: z.string().optional().describe("压到指定时长（秒），如抖音填 58；不填用自然语速"),
      push: z.string().optional().describe("是否推送到飞书：yes / no，默认 yes"),
    },
  },
  ({ date, targetSec, push }) => {
    const d = date && date.trim() ? date.trim() : "今天（用当前日期）";
    const t = targetSec && targetSec.trim() ? ` -TargetSec ${targetSec.trim()}` : "";
    const noPush = push === "no" ? " -NoPush" : "";
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `把 ${d} 的「机枢日报」做成竖版晨报视频，走现成的流水线，不要自己另写脚本。`,
              "",
              "步骤：",
              "1. 先确认日报源存在：`E:\\ai\\ainews\\公众号\\<日期>-机枢日报.md`。不在就直接告诉我缺哪天的稿子，**不要编内容**。",
              "2. 确认 http://localhost:3000 有响应（可以调 `check_dev_server` page=/render/brief）；没起就在 `E:\\ai\\mcp-video` 跑 `npm run site`（画布在 site/ 子目录），别自己改页面代码。",
              "3. 执行：",
              "```",
              `powershell -NoProfile -ExecutionPolicy Bypass -File E:\\ai\\mcp-video\\scripts\\render-brief.ps1${date && date.trim() ? ` -Date ${date.trim()}` : ""}${t}${noPush}`,
              "```",
              "   全链路约 5–6 分钟（解析 → 旁白 → 渲染 → 封面 → 推送 → 发布包），耐心等它跑完，不要中途重复执行。",
              "4. 跑完读三样东西再汇报：`logs\\brief-video-<yyyyMMdd>.log` 结尾、锁文件 `logs\\.brief-video-<date>.done` 的每一行、`renders\\` 里当天最新的 mp4 与 cover png。",
              "5. 汇报格式：成片绝对路径 + 分辨率/帧率/时长/体积、封面路径、发布包目录、飞书推送是否成功。数值都要来自文件或 ffprobe 实测，别估算。",
              "",
              "失败定位（脚本退出码）：3 = 日报 md 不存在；4 = 解析/旁白/渲染环节出错（看日志里最后一个 ⚠ 或 ❌）；5 = 找不到 node.exe；其它非 0 先看日志再决定，不要盲目重跑。",
            ].join("\n"),
          },
        },
      ],
    };
  },
);

async function main() {
  const sub = process.argv[2];
  if (sub === "render" || sub === "still") {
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
        "nextjs-video-mcp —— 把 Next.js 页面渲染成 MP4 的 MCP 服务",
        "",
        "用法：",
        "  node dist/index.js                （stdio 传输，供 Claude Code / Cursor 调用）",
        "  node dist/index.js render --page /render/demo --duration auto --name demo",
        "  node dist/index.js still  --page /render/demo --at 2 --name cover",
        "",
        "命令行的 render 参数：--page --duration(秒或 auto) --fps --size --name --out-dir --crf --audio --volume --bgm --bgm-volume --wait-selector --workers --keep-frames",
        "",
        "环境变量：",
        "  VIDEO_MCP_BASE_URL    Next.js 服务地址，默认 http://localhost:3000",
        "  VIDEO_MCP_OUTPUT_DIR  成片输出目录，默认 ./renders",
        "  VIDEO_MCP_WORK_DIR    临时帧目录，默认 系统临时目录/nextjs-video-mcp",
        "  CHROME_PATH           浏览器可执行文件，默认自动探测 Chrome/Edge",
        "  FFMPEG_PATH           ffmpeg 路径，默认走 PATH",
      ].join("\n") + "\n",
    );
    return;
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[nextjs-video-mcp] v${VERSION} 已就绪（stdio）`);
}

main().catch((err) => {
  console.error("[nextjs-video-mcp] 启动失败：", err);
  process.exit(1);
});
