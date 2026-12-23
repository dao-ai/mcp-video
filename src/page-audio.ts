/**
 * 导出页面里由 Web Audio「合成」出来的声音。
 *
 * 逐帧截图这条路天生没有时间轴可录：页面在真实时间里放出来的声音，跟一帧一帧摆拍的
 * 画面不在同一个时钟上。所以这里不录音，而是**换掉页面拿到的 AudioContext**：
 * 页面执行前注入一段脚本，把 `new AudioContext()` 一律换成同长度的
 * `OfflineAudioContext`，并让它的 `currentTime` 跟着我们的拍摄时间轴走。
 * 页面照原样建节点、照原样 `start(ctx.currentTime + x)`，全部落在这条离线时间轴上；
 * 拍完再 `startRendering()` 一次性把整段声音渲出来 —— 采样级对齐，不存在录制漂移。
 *
 * 顺带把自动播放策略也绕开了：OfflineAudioContext 不需要用户手势就能跑，
 * headless 里没有声音设备也不影响。
 *
 * 已知边界（文档里也写了）：
 * - 只认「页面自己合成」的声音。页面里 `<audio>`/`new Audio()` 播的文件不在这里，
 *   直接把那个文件路径传给 `audioPath` 更准；
 * - 页面若用 `performance.now()` 而不是 `ctx.currentTime` 来排音，节拍会按我们喂的
 *   虚拟时钟走（每个步进点都会重新调度），可能出现同一声被叠两次；
 * - 页面调用 `createMediaStreamDestination()` 时给的是空壳（离线上下文没有真实流）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { launchBrowser, preparePage } from "./render.js";

/** 离线渲染统一用 48 kHz，跟成片音轨一致，省一次重采样 */
export const PAGE_AUDIO_SAMPLE_RATE = 48000;
/** 声道数固定立体声：页面给的单声道节点会自动上混 */
export const PAGE_AUDIO_CHANNELS = 2;
/** 渲染窗口在片尾后多留一点，避免正好卡在结尾的余音被切掉（最终仍按 durationSec 截断） */
const TAIL_SEC = 0.5;
/** 每次从页面里搬多少帧 PCM（5 秒 ≈ 1 MB，base64 后 1.3 MB，稳） */
const READ_CHUNK_SEC = 5;
/** 时间轴最多步进这么多次：长片降采样步进，别为了 3 分钟的片子跑 5000 次 rAF */
const MAX_STEPS = 1200;

export interface PageAudioInitOptions {
  /** 需要覆盖的片长（秒） */
  durationSec: number;
  /** 从页面动画的第几秒开始拍（page audio 也要覆盖到这一段） */
  startOffsetSec?: number;
}

/**
 * 生成注入到页面的初始化脚本。
 * 纯字符串拼接，不使用模板内插以外的语法，方便单测直接比对关键片段。
 */
export function pageAudioInitScript(o: PageAudioInitOptions): string {
  const span = (o.startOffsetSec ?? 0) + o.durationSec + TAIL_SEC;
  return `(() => {
  var SR = ${PAGE_AUDIO_SAMPLE_RATE};
  var SPAN = ${span.toFixed(3)};
  var Orig = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Orig) {
    window.__mcpAudioError = "浏览器不支持 OfflineAudioContext";
    return;
  }
  var shared = null;
  var clock = 0;
  window.__mcpSetAudioClock = function (t) { clock = t; };

  function build() {
    var ctx = new Orig(${PAGE_AUDIO_CHANNELS}, Math.max(1, Math.ceil(SPAN * SR)), SR);
    // currentTime 是页面的"现在几点"：换成我们喂的拍摄时刻，页面按它排的音就落在对的绝对时间上
    Object.defineProperty(ctx, "currentTime", { configurable: true, get: function () { return clock; } });
    Object.defineProperty(ctx, "state", { configurable: true, get: function () { return "running"; } });
    // 离线上下文没有这几个方法，页面常拿它们做"解锁声音"，给个无副作用的实现
    ctx.resume = function () { return Promise.resolve(); };
    ctx.suspend = function () { return Promise.resolve(); };
    ctx.close = function () { return Promise.resolve(); };
    ctx.createMediaStreamDestination = function () {
      return { stream: new MediaStream(), connect: function () {}, disconnect: function () {} };
    };
    ctx.createMediaStreamSource = function () {
      return { connect: function () {}, disconnect: function () {} };
    };
    // 页面自己调 startRendering 也照走，只能渲一次
    var realStart = ctx.startRendering.bind(ctx);
    var rendered = null;
    ctx.startRendering = function () {
      if (!rendered) rendered = realStart();
      return rendered;
    };
    return ctx;
  }

  function Shim() {
    if (!shared) shared = build();
    return shared;
  }
  Shim.prototype = Orig.prototype;

  try {
    Object.defineProperty(window, "AudioContext", { configurable: true, writable: true, value: Shim });
    Object.defineProperty(window, "webkitAudioContext", { configurable: true, writable: true, value: Shim });
  } catch (err) {
    window.__mcpAudioError = String(err);
  }

  window.__mcpPageAudioState = function () {
    return { hasContext: Boolean(shared), error: window.__mcpAudioError || null };
  };

  window.__mcpRenderPageAudio = async function () {
    if (!shared) return { ok: false, reason: "页面没有创建 AudioContext" };
    var buf = await shared.startRendering();
    window.__mcpRenderedBuffer = buf;
    return { ok: true, sampleRate: buf.sampleRate, length: buf.length, channels: buf.numberOfChannels };
  };

  // 单声道 PCM（int16 LE）按 base64 回传：比逐样本 JSON 快两个数量级
  window.__mcpReadPcm = function (channel, start, count) {
    var buf = window.__mcpRenderedBuffer;
    if (!buf) return "";
    var data = buf.getChannelData(channel);
    var end = Math.min(data.length, start + count);
    var n = Math.max(0, end - start);
    var bytes = new Uint8Array(n * 2);
    for (var i = 0; i < n; i += 1) {
      var s = Math.max(-1, Math.min(1, data[start + i]));
      var iv = Math.round(s < 0 ? s * 0x8000 : s * 0x7fff);
      bytes[i * 2] = iv & 0xff;
      bytes[i * 2 + 1] = (iv >> 8) & 0xff;
    }
    var out = "";
    var CHUNK = 0x8000;
    for (var p = 0; p < bytes.length; p += CHUNK) {
      out += String.fromCharCode.apply(null, bytes.subarray(p, Math.min(bytes.length, p + CHUNK)));
    }
    return btoa(out);
  };
})();`;
}

/** 44 字节的 PCM WAV 头 */
export function wavHeader(dataBytes: number, sampleRate: number, channels: number): Buffer {
  const buf = Buffer.alloc(44);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28); // byte rate
  buf.writeUInt16LE(channels * 2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

/**
 * 从「整条离线时间轴」里挖出要的那一段：跳过 startOffsetSec，取 durationSec，
 * 不够就在尾部补静音。纯函数，单测直接对着数字看。
 */
export function planPcmWindow(o: {
  totalFrames: number;
  sampleRate: number;
  startOffsetSec: number;
  durationSec: number;
}): { skipFrames: number; takeFrames: number; padFrames: number; outFrames: number } {
  const want = Math.max(0, Math.round(o.durationSec * o.sampleRate));
  const skipFrames = Math.min(o.totalFrames, Math.max(0, Math.round(o.startOffsetSec * o.sampleRate)));
  const available = Math.max(0, o.totalFrames - skipFrames);
  const takeFrames = Math.min(want, available);
  return { skipFrames, takeFrames, padFrames: Math.max(0, want - takeFrames), outFrames: want };
}

export interface CapturePageAudioOptions {
  url: string;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  startOffsetSec?: number;
  waitSelector?: string;
  hideSelectors?: string[];
  readyTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** 写出的 WAV 绝对路径（调用方负责清理） */
  outPath: string;
  signal?: AbortSignal;
}

export interface CapturePageAudioResult {
  path: string;
  durationSec: number;
  sampleRate: number;
  channels: number;
  /** 页面确实建过 AudioContext */
  found: boolean;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("任务已取消");
}

/**
 * 把页面里 Web Audio 合成的声音离线渲成一条 WAV。
 *
 * 三步：①带拦截脚本打开页面；②按拍摄时间轴步进（页面在每帧里排的音就落在对应时刻）；
 * ③一次性渲染 + 分块把 PCM 搬回 Node，裁成 [startOffset, startOffset+durationSec]。
 */
export async function capturePageAudio(
  opts: CapturePageAudioOptions,
): Promise<CapturePageAudioResult> {
  const sampleRate = PAGE_AUDIO_SAMPLE_RATE;
  const offsetSec = opts.startOffsetSec ?? 0;
  const durationSec = opts.durationSec;
  const browser = await launchBrowser();
  try {
    const page = await preparePage(browser, {
      url: opts.url,
      width: opts.width,
      height: opts.height,
      waitSelector: opts.waitSelector,
      hideSelectors: opts.hideSelectors,
      readyTimeoutMs: opts.readyTimeoutMs,
      idleTimeoutMs: opts.idleTimeoutMs,
      initScript: pageAudioInitScript({ durationSec, startOffsetSec: offsetSec }),
    });

    // 按时间轴步进：这一步不是给画面看的，是让页面里"到点排音"的代码真的跑一遍。
    // 长片把步进抽稀到 MAX_STEPS 以内（音频排布通常比画面颗粒粗得多）。
    // 不每步都等 rAF：等一帧就是 ~16 ms，180 步能白等 3 秒；每 10 步放一帧让页面的
    // 微任务/异步回调落地就够了。
    const durationMs = Math.round(durationSec * 1000);
    const stepMs = Math.max(1000 / opts.fps, durationMs / MAX_STEPS);
    let step = 0;
    for (let ms = 0; ms <= durationMs; ms += stepMs) {
      throwIfAborted(opts.signal);
      step += 1;
      await page.evaluate(
        async ({ tSec, tMs, yieldFrame }) => {
          const w = window as unknown as {
            __mcpSetAudioClock?: (t: number) => void;
            __mcpSeek?: (t: number) => void;
          };
          w.__mcpSetAudioClock?.(tSec);
          w.__mcpSeek?.(tMs);
          if (yieldFrame) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        },
        { tSec: offsetSec + ms / 1000, tMs: Math.round(offsetSec * 1000) + ms, yieldFrame: step % 10 === 0 },
      );
    }

    const state = await page.evaluate(() =>
      (window as unknown as { __mcpPageAudioState?: () => { hasContext: boolean; error: string | null } })
        .__mcpPageAudioState?.(),
    );
    if (!state?.hasContext) {
      throw new Error(
        `页面没有创建 AudioContext，抓不到页面音频${state?.error ? `（${state.error}）` : ""}。\n` +
          `pageAudio 只适用于页面自己用 Web Audio 合成的音效；页面里播的 mp3/wav 请直接传 audioPath。`,
      );
    }

    const meta = (await page.evaluate(() =>
      (window as unknown as { __mcpRenderPageAudio?: () => Promise<unknown> }).__mcpRenderPageAudio?.(),
    )) as { ok: boolean; reason?: string; sampleRate?: number; length?: number } | undefined;
    if (!meta?.ok) throw new Error(`页面音频离线渲染失败：${meta?.reason ?? "未知原因"}`);

    const totalFrames = meta.length ?? 0;
    const plan = planPcmWindow({ totalFrames, sampleRate, startOffsetSec: offsetSec, durationSec });

    // 分块把每个声道的 PCM 搬回来（base64 → Buffer）
    const chunkFrames = Math.max(1, Math.round(READ_CHUNK_SEC * sampleRate));
    const channels: Buffer[] = [];
    for (let ch = 0; ch < PAGE_AUDIO_CHANNELS; ch += 1) {
      const parts: Buffer[] = [];
      for (let read = 0; read < plan.takeFrames; read += chunkFrames) {
        throwIfAborted(opts.signal);
        const count = Math.min(chunkFrames, plan.takeFrames - read);
        const b64 = await page.evaluate(
          (a) =>
            (window as unknown as {
              __mcpReadPcm?: (channel: number, start: number, count: number) => string;
            }).__mcpReadPcm?.(a.channel, a.start, a.count) ?? "",
          { channel: ch, start: plan.skipFrames + read, count },
        );
        parts.push(Buffer.from(b64, "base64"));
      }
      channels.push(Buffer.concat(parts, plan.takeFrames * 2));
    }

    // 交织成 int16 LE
    const out = Buffer.alloc(plan.outFrames * PAGE_AUDIO_CHANNELS * 2);
    for (let i = 0; i < plan.takeFrames; i += 1) {
      for (let ch = 0; ch < PAGE_AUDIO_CHANNELS; ch += 1) {
        const src = channels[ch];
        const at = i * 2;
        if (at + 1 < src.length) {
          out[(i * PAGE_AUDIO_CHANNELS + ch) * 2] = src[at];
          out[(i * PAGE_AUDIO_CHANNELS + ch) * 2 + 1] = src[at + 1];
        }
        // 取不到的就是静音（plan.padFrames 已经在末尾留好位置）
      }
    }

    await fs.mkdir(path.dirname(opts.outPath), { recursive: true });
    await fs.writeFile(opts.outPath, Buffer.concat([wavHeader(out.length, sampleRate, PAGE_AUDIO_CHANNELS), out]));
    return {
      path: opts.outPath,
      durationSec: plan.outFrames / sampleRate,
      sampleRate,
      channels: PAGE_AUDIO_CHANNELS,
      found: true,
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
